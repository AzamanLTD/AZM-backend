/**
 * Kitchen routing, the hold and the pass, on real PostgreSQL through the real
 * routers (owner decision, 7 Dec 2026).
 *
 * WHAT THIS PROVES
 *   • routing CONFIRM (the default): a dish added to a tab, by staff or by the
 *     customer, waits as a PENDING ticket; a waiter confirms or declines it;
 *     a decline takes the dish off the bill; "send to the kitchen" still works
 *     and replaces the waiting tickets;
 *   • routing AUTO: the dish is a NEW ticket at once, at its section's station;
 *   • the hold: new tickets queue as HELD; the queue is released all at once,
 *     or ticket by ticket; turning the hold off releases it; a branch hold
 *     holds that branch only; two staff releasing (or confirming) at the same
 *     time move each ticket exactly once;
 *   • the pass: READY -> SERVED; HELD/PENDING tickets cannot be bumped;
 *   • "out": the line is cancelled, the dish leaves the bill and the product
 *     is sold out at once;
 *   • the customer's tab read says each line's kitchen state, and the live
 *     events go to the kitchen and tab rooms;
 *   • rights: a waiter confirms and serves but cannot hold the kitchen or set
 *     routing; a chef holds and releases but cannot set routing; staff of
 *     another business reach nothing.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { req.user = global.__KR_USER__; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));

const { PrismaClient } = require('@prisma/client');
const dineInRoutes = require('../routes/dineInRoutes');
const businessOSRoutes = require('../routes/businessOSRoutes');
const priceService = require('../services/businessPriceService');
const live = require('../src/sockets/liveChannels');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[kitchen-routing] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

// A stand-in Socket.IO server that records what went to which rooms.
function recordingIO() {
    const sent = [];
    const target = (rooms) => ({
        to: (room) => target([...rooms, room]),
        emit: (event, payload) => { sent.push({ rooms, event, payload }); },
    });
    return { sent, to: (room) => target([room]) };
}

run('kitchen routing, hold and pass (real PostgreSQL)', () => {
    let db;
    let app;
    let io;
    let seq = 0;

    const NAME = 'KitchenRouting Test';
    const USER = 'kitroute-user';
    const asUser = (user) => { global.__KR_USER__ = user ? { id: user.id } : null; };

    beforeAll(() => {
        db = new PrismaClient();
        app = express();
        app.use(express.json());
        app.set('prisma', db);
        app.set('logger', { error: () => {}, warn: () => {} });
        app.use('/api/dine-in', dineInRoutes);
        app.use('/api/business-os', businessOSRoutes);
    });
    afterAll(async () => {
        live.setLiveIO(null);
        await db.$disconnect();
    });

    async function cleanup() {
        global.__KR_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            await db.kitchenOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.kitchenControl.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessEmployee.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessRole.deleteMany({ where: { businessProfileId: { in: ids }, key: 'KDS_CONTINUITY' } });
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.catalogSection.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => {
        await cleanup();
        io = recordingIO();
        live.setLiveIO(io);
    });
    afterAll(cleanup);

    async function seedUser(tag) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`,
                email: `kitroute-${tag}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(600000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
            },
        });
    }

    async function employ(profile, role) {
        const user = await seedUser(role.toLowerCase());
        await db.businessEmployee.create({
            data: { businessProfileId: profile.id, userId: user.id, role, permissions: EMPLOYEE_ROLE_TEMPLATES[role].permissions },
        });
        return user;
    }

    async function seedRestaurant() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-KRT-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const otherBranch = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Labone', address: 'Accra', latitude: 5.56, longitude: -0.17 },
        });
        const table = await db.businessTable.create({ data: { locationId: location.id, label: 'T4' } });
        const otherTable = await db.businessTable.create({ data: { locationId: otherBranch.id, label: 'L1' } });
        const grill = await db.catalogSection.create({ data: { businessProfileId: profile.id, name: 'Grill', station: 'GRILL' } });
        const product = async (name, priceGhs, sectionId = null) => {
            seq += 1;
            const row = await db.businessProduct.create({
                data: {
                    businessProfileId: profile.id, name, priceUsdc: '999',
                    slug: `kitroute-${Date.now()}-${seq}`, catalogSectionId: sectionId,
                },
            });
            await db.$transaction((tx) => priceService.setPrice(tx, {
                businessProductId: row.id, amountGhs: priceGhs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
            }));
            return row;
        };
        const suya = await product('Suya', '40.00', grill.id);
        const jollof = await product('Jollof', '35.00');
        const customer = await seedUser('c');
        const waiter = await employ(profile, 'WAITER');
        const chef = await employ(profile, 'CHEF');
        const cashier = await employ(profile, 'CASHIER');
        return { owner, profile, location, otherBranch, table, otherTable, suya, jollof, customer, waiter, chef, cashier };
    }

    const api = {
        openTab: (body) => request(app).post('/api/dine-in/tabs').send(body),
        staffAdd: (tabId, body) => request(app).post(`/api/dine-in/tabs/${tabId}/items`).send(body),
        customerAdd: (tabId, body) => request(app).post(`/api/dine-in/tabs/${tabId}/customer-items`).send(body),
        readTab: (tabId) => request(app).get(`/api/dine-in/tabs/${tabId}`),
        board: (q = '') => request(app).get(`/api/business-os/restaurant/kds${q}`),
        settings: (q = '') => request(app).get(`/api/business-os/restaurant/kitchen/settings${q}`),
        setRouting: (kitchenRouting) => request(app).put('/api/business-os/restaurant/kitchen/settings').send({ kitchenRouting }),
        hold: (body) => request(app).post('/api/business-os/restaurant/kitchen/hold').send(body),
        release: (body = {}) => request(app).post('/api/business-os/restaurant/kitchen/release').send(body),
        confirm: (id) => request(app).post(`/api/business-os/restaurant/kds/${id}/confirm`).send({}),
        confirmTab: (dineInTabId) => request(app).post('/api/business-os/restaurant/kds/confirm-tab').send({ dineInTabId }),
        decline: (id) => request(app).post(`/api/business-os/restaurant/kds/${id}/decline`).send({}),
        served: (id) => request(app).post(`/api/business-os/restaurant/kds/${id}/served`).send({}),
        bump: (id) => request(app).post(`/api/business-os/restaurant/kds/${id}/bump`).send({}),
        out: (id, itemId) => request(app).post(`/api/business-os/restaurant/kds/${id}/items/${itemId}/out`).send({}),
        send: (body) => request(app).post('/api/business-os/restaurant/kds').send(body),
    };

    async function customerTab(r) {
        asUser(r.owner);
        const opened = await api.openTab({ customerAzamanId: r.customer.azamanId, currency: 'GHS', locationId: r.location.id, tableId: r.table.id });
        expect(opened.status).toBe(201);
        return opened.body.id;
    }

    const ticketsOf = (tabId) => db.kitchenOrder.findMany({ where: { dineInTabId: tabId }, include: { items: true }, orderBy: { createdAt: 'asc' } });
    const statesOf = async (tabId) => {
        asUser(null);
        const tab = await db.dineInTab.findUnique({ where: { id: tabId }, select: { customerId: true } });
        asUser({ id: tab.customerId });
        const read = await api.readTab(tabId);
        expect(read.status).toBe(200);
        return Object.fromEntries(read.body.tab.items.map((i) => [i.name, i.kitchenState]));
    };

    test.each(['status', 'bump', 'item-status', 'assign-chef', 'served'])(
        'a queued %s cannot use kitchen rights withdrawn after the first successful action',
        async action => {
            const r = await seedRestaurant();
            const businessProfileId = r.profile.id;
            const locationId = r.location.id;
            const right = 'restaurant.kitchen.manage';
            const chef = await db.businessEmployee.findFirstOrThrow({ where: { businessProfileId, userId: r.chef.id } });
            const role = await db.businessRole.create({ data: {
                businessProfileId, key: 'KDS_CONTINUITY', label: 'Kitchen', permissions: [right],
            } });
            const grant = await db.employeeRoleAssignment.create({ data: {
                businessProfileId, locationId, employeeId: chef.id, roleId: role.id,
            } });
            const ticket = await db.kitchenOrder.create({ data: {
                businessProfileId, locationId, ticketNumber: 501, allergyAlerts: [],
                items: { create: [{ name: 'Soup', quantity: 1, modifiers: [] }] },
            } });
            const read = () => db.kitchenOrder.findUniqueOrThrow({ where: { id: ticket.id }, include: { items: true } });
            asUser(r.chef);
            expect((await api.bump(ticket.id)).status).toBe(200);
            if (action === 'served') expect((await api.bump(ticket.id)).status).toBe(200);
            const before = await read();
            const events = io.sent.length;
            const send = () => {
                const path = '/api/business-os/restaurant/kds/' + ticket.id + '/' + action;
                const method = ['status', 'item-status'].includes(action) ? 'patch' : 'post';
                return request(app)[method](path).send({
                    locationId, expectedStatus: before.status, expectedUpdatedAt: before.updatedAt.toISOString(),
                    itemId: before.items[0].id, employeeId: chef.id, status: action === 'item-status' ? 'PREPARING' : 'READY',
                    authority: { actor: { id: r.owner.id } },
                });
            };
            let pending;
            await db.$transaction(async tx => {
                await tx.$queryRaw`SELECT id FROM "KitchenOrder" WHERE id = ${ticket.id} FOR UPDATE`;
                pending = Promise.resolve(send());
                const deadline = Date.now() + 6000;
                for (;;) {
                    const [state] = await tx.$queryRaw`
                        SELECT EXISTS (
                            SELECT 1 FROM pg_locks
                            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                        ) AS blocked`;
                    if (state.blocked) break;
                    if (Date.now() > deadline) throw new Error('The kitchen action did not wait for the ticket');
                    await new Promise(resolve => setTimeout(resolve, 15));
                }
                await tx.employeeRoleAssignment.update({ where: { id: grant.id }, data: { revokes: [right] } });
            }, { timeout: 10000 });
            // A serializable chef handoff refuses a competing edit without
            // replaying it. A dish retries and checks the new grant again.
            const denied = action === 'assign-chef'
                ? { status: 409, body: { code: 'TICKET_CHANGED' } }
                : { status: 403, body: { code: 'WORK_ACCESS_CHANGED' } };
            expect(await pending).toMatchObject(denied);
            expect((await send()).status).toBe(403);
            expect(await read()).toEqual(before);
            expect(io.sent).toHaveLength(events);
        }, 15000,
    );

    test('the actual ticket outlet governs every cooking action and the assigned chef', async () => {
        const r = await seedRestaurant();
        const bp = r.profile.id;
        const chef = await db.businessEmployee.findFirst({ where: { businessProfileId: bp, userId: r.chef.id } });
        const role = await db.businessRole.create({
            data: {
                businessProfileId: bp, key: 'KDS_CONTINUITY', label: 'Osu kitchen',
                permissions: ['restaurant.kitchen.view', 'restaurant.kitchen.manage'],
            },
        });
        const assignment = await db.employeeRoleAssignment.create({
            data: { businessProfileId: bp, roleId: role.id, employeeId: chef.id, locationId: r.location.id },
        });
        const make = (locationId, ticketNumber) => db.kitchenOrder.create({
            data: {
                businessProfileId: bp, locationId, ticketNumber, allergyAlerts: [],
                items: { create: [{ name: 'Soup', quantity: 1, modifiers: [] }] },
            },
            include: { items: true },
        });
        const local = await make(r.location.id, 401);
        const other = await make(r.otherBranch.id, 402);
        const path = (id) => '/api/business-os/restaurant/kds/' + id;
        asUser(r.chef);
        const board = await api.board('?locationId=' + r.location.id);
        expect(board.status).toBe(200);
        expect(board.body.board.allOrders.map(t => t.id)).toEqual([local.id]);
        expect((await api.board('?locationId=' + r.otherBranch.id)).status).toBe(403);
        // Claiming the right branch in the body cannot move a different
        // branch's ticket. Legacy actions that name no branch are safe too.
        const fake = { locationId: r.location.id };
        expect((await request(app).patch(path(other.id) + '/status').send({ ...fake, status: 'PREPARING' })).status).toBe(403);
        expect((await api.bump(other.id)).status).toBe(403);
        expect((await request(app).patch(path(other.id) + '/item-status').send({
            ...fake, itemId: other.items[0].id, status: 'PREPARING',
        })).status).toBe(403);
        expect((await request(app).post(path(other.id) + '/assign-chef').send({
            ...fake, employeeId: chef.id,
        })).status).toBe(403);
        asUser(r.owner);
        const wrongChef = await request(app).post(path(other.id) + '/assign-chef').send({ employeeId: chef.id });
        expect(wrongChef.status).toBe(403);
        expect(wrongChef.body.code).toBe('CHEF_NOT_AT_OUTLET');
        const untouched = await db.kitchenOrder.findUnique({ where: { id: other.id }, include: { items: true } });
        expect(untouched).toMatchObject({ status: 'NEW', employeeId: null, items: [{ status: 'NEW' }] });

        asUser(r.chef);
        const start = await request(app).post(path(local.id) + '/assign-chef').send({
            employeeId: chef.id, expectedStatus: 'NEW', expectedEmployeeId: null,
        });
        expect(start.status).toBe(200);
        expect(start.body.order.status).toBe('PREPARING');
        const stale = await request(app).post(path(local.id) + '/bump').send({ expectedStatus: 'NEW' });
        expect(stale.status).toBe(409);
        expect(stale.body.code).toBe('TICKET_CHANGED');
        // Turning a hold off also releases tickets. It must check the same
        // rights as an explicit release, even when no outlet was supplied.
        expect((await api.hold({ on: false })).status).toBe(400);
        expect((await api.release()).status).toBe(400);
        expect((await api.hold({ on: false, locationId: r.otherBranch.id })).status).toBe(403);
        expect((await api.release({ locationId: r.otherBranch.id })).status).toBe(403);
        expect((await api.hold({ on: true, locationId: r.location.id })).status).toBe(200);
        await db.employeeRoleAssignment.update({
            where: { id: assignment.id }, data: { revokes: ['restaurant.kitchen.manage'] },
        });
        expect((await api.bump(local.id)).status).toBe(403);
        expect((await api.hold({ on: false, locationId: r.location.id })).status).toBe(403);
        expect((await api.release({ locationId: r.location.id })).status).toBe(403);
        expect(await db.kitchenControl.findFirst({
            where: { businessProfileId: bp, scopeKey: r.location.id },
        })).toMatchObject({ holdActive: true });
        expect((await db.kitchenOrder.findUnique({ where: { id: local.id } })).status).toBe('PREPARING');
    });

    test('CONFIRM (the default): dishes wait for a waiter, who confirms or declines them', async () => {
        const r = await seedRestaurant();
        const tabId = await customerTab(r);

        asUser(r.owner);
        const kitchen = (await api.settings()).body;
        expect(kitchen.settings).toMatchObject({ kitchenRouting: 'CONFIRM', pendingCount: 0, queuedCount: 0 });
        expect(kitchen.branches.map((b) => b.id).sort()).toEqual([r.location.id, r.otherBranch.id].sort());

        // The customer orders from the app; the waiter adds a dish.
        asUser(r.customer);
        const suya = await api.customerAdd(tabId, { productId: r.suya.id, quantity: 1 });
        expect(suya.status).toBe(201);
        asUser(r.waiter);
        const jollof = await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 2 });
        expect(jollof.status).toBe(200);

        const [suyaTicket, jollofTicket] = await ticketsOf(tabId);
        expect(suyaTicket).toMatchObject({ status: 'PENDING', station: 'GRILL', tableNumber: 'T4', locationId: r.location.id });
        expect(suyaTicket.items).toEqual([expect.objectContaining({ name: 'Suya', quantity: 1, status: 'PENDING', station: 'GRILL', dineInTabItemId: suya.body.item.id })]);
        expect(jollofTicket).toMatchObject({ status: 'PENDING', station: 'HOT' });
        expect(await statesOf(tabId)).toEqual({ Suya: 'AWAITING_CONFIRMATION', Jollof: 'AWAITING_CONFIRMATION' });

        // The kitchen screen heard about both; the tab room heard the states.
        const newOrders = io.sent.filter((e) => e.event === 'kds_new_order');
        expect(newOrders).toHaveLength(2);
        expect(newOrders[0].rooms).toEqual(expect.arrayContaining([`biz_${r.profile.id}_kitchen`, `biz_${r.profile.id}_loc_${r.location.id}_kitchen`]));
        const tabEvents = io.sent.filter((e) => e.event === 'tab_kitchen_updated');
        expect(tabEvents.at(-1).rooms).toEqual(expect.arrayContaining([`dinein_tab_${tabId}`, `dinein_table_${r.table.id}`, `user_${r.customer.id}`]));

        // A waiter sees the board and confirms one; a second confirm is refused.
        asUser(r.waiter);
        const board = await api.board();
        expect(board.status).toBe(200);
        expect(board.body.board.counts).toMatchObject({ PENDING: 2 });
        expect(board.body.board.stations).toEqual(expect.arrayContaining(['GRILL', 'HOT']));
        const ok = await api.confirm(suyaTicket.id);
        expect(ok.status).toBe(200);
        expect(ok.body.order).toMatchObject({ id: suyaTicket.id, status: 'NEW', confirmedById: r.waiter.id });
        expect(ok.body.order.items[0].status).toBe('NEW');
        const again = await api.confirm(suyaTicket.id);
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('NOT_PENDING');

        // The other is declined: it leaves the bill.
        const no = await api.decline(jollofTicket.id);
        expect(no.status).toBe(200);
        expect(no.body.order.status).toBe('CANCELLED');
        expect(no.body.removedTabItemIds).toEqual([jollof.body.id]);
        expect(await db.dineInTabItem.findUnique({ where: { id: jollof.body.id } })).toBeNull();
        expect(await statesOf(tabId)).toEqual({ Suya: 'SENT' });
    });

    test('CONFIRM: a dish staff add and send with one tap is in the kitchen at once, in their name; on hold it queues', async () => {
        const r = await seedRestaurant();
        const tabId = await customerTab(r);
        asUser(r.cashier);
        expect((await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1, send: true })).status).toBe(200);
        const [sent] = await ticketsOf(tabId);
        expect(sent).toMatchObject({ status: 'NEW', confirmedById: r.cashier.id });
        expect(sent.confirmedAt).toBeInstanceOf(Date);
        expect(sent.items[0].status).toBe('NEW');
        expect(await statesOf(tabId)).toEqual({ Jollof: 'SENT' });

        // Only the yes itself counts, and a guest cannot send their own.
        asUser(r.cashier);
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1, send: 'false' });
        asUser(r.customer);
        await api.customerAdd(tabId, { productId: r.suya.id, quantity: 1, send: true });
        expect((await ticketsOf(tabId)).slice(1).map((t) => t.status)).toEqual(['PENDING', 'PENDING']);

        asUser(r.owner);
        expect((await api.hold({ on: true })).status).toBe(200);
        asUser(r.cashier);
        await api.staffAdd(tabId, { productId: r.suya.id, quantity: 1, send: true });
        expect((await ticketsOf(tabId)).at(-1)).toMatchObject({ status: 'HELD', confirmedById: r.cashier.id });
    });

    test('"send to the kitchen" from the counter replaces the waiting tickets; confirm-tab confirms them all', async () => {
        const r = await seedRestaurant();
        const tabId = await customerTab(r);
        asUser(r.owner);
        await api.staffAdd(tabId, { productId: r.suya.id, quantity: 1 });
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 3 });

        const sent = await api.send({ dineInTabId: tabId });
        expect(sent.status).toBe(201);
        expect(sent.body.order).toMatchObject({ status: 'NEW', confirmedById: r.owner.id });
        expect(sent.body.order.items.map((i) => [i.name, i.quantity, i.station])).toEqual([['Suya', 1, 'GRILL'], ['Jollof', 3, 'HOT']]);
        const all = await ticketsOf(tabId);
        expect(all.map((t) => t.status)).toEqual(['NEW']);
        expect(io.sent.some((e) => e.event === 'kds_order_updated' && e.payload.order.withdrawn === true)).toBe(true);

        // confirm-tab: everything still waiting on a tab goes in one tap.
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        await api.staffAdd(tabId, { productId: r.suya.id, quantity: 1 });
        const tapped = await api.confirmTab(tabId);
        expect(tapped.status).toBe(200);
        expect(tapped.body.confirmed.map((o) => o.status)).toEqual(['NEW', 'NEW']);
        expect((await db.kitchenOrder.count({ where: { dineInTabId: tabId, status: 'PENDING' } }))).toBe(0);
    });

    test('AUTO: a dish goes straight to the kitchen; the pass serves it; held or pending tickets cannot be bumped', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        expect((await api.setRouting('AUTO')).body.settings.kitchenRouting).toBe('AUTO');
        expect(io.sent.some((e) => e.event === 'kitchen_settings_changed')).toBe(true);
        const tabId = await customerTab(r);
        asUser(r.customer);
        await api.customerAdd(tabId, { productId: r.suya.id, quantity: 2 });
        const [ticket] = await ticketsOf(tabId);
        expect(ticket).toMatchObject({ status: 'NEW', station: 'GRILL' });
        expect(await statesOf(tabId)).toEqual({ Suya: 'SENT' });

        asUser(r.chef);
        expect((await api.bump(ticket.id)).body.order.status).toBe('PREPARING');
        expect(await statesOf(tabId)).toEqual({ Suya: 'PREPARING' });
        asUser(r.chef);
        expect((await api.bump(ticket.id)).body.order.status).toBe('READY');
        expect(io.sent.some((e) => e.event === 'kds_pass_ready' && e.payload.order.id === ticket.id)).toBe(true);
        expect(await statesOf(tabId)).toEqual({ Suya: 'READY' });

        asUser(r.waiter);
        const served = await api.served(ticket.id);
        expect(served.status).toBe(200);
        expect(served.body.order.status).toBe('SERVED');
        expect(await statesOf(tabId)).toEqual({ Suya: 'SERVED' });

        // Hold the kitchen: the next dish queues and cannot be bumped.
        asUser(r.chef);
        await api.hold({ on: true });
        asUser(r.customer);
        await api.customerAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        const held = (await ticketsOf(tabId)).at(-1);
        expect(held.status).toBe('HELD');
        asUser(r.chef);
        const refused = await api.bump(held.id);
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('TICKET_NOT_IN_KITCHEN');
        expect(await statesOf(tabId)).toEqual({ Suya: 'SERVED', Jollof: 'HELD' });
    });

    test('the hold queues new tickets; release selected, then all by turning it off; who and when is recorded', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        await api.setRouting('AUTO');
        const tabId = await customerTab(r);

        asUser(r.chef);
        const on = await api.hold({ on: true });
        expect(on.status).toBe(200);
        expect(on.body.settings.hold).toMatchObject({ holdActive: true, businessWide: true, holdSetById: r.chef.id });
        expect(on.body.settings.hold.holdSetByName).toBe(r.chef.username);
        expect(io.sent.some((e) => e.event === 'kds_hold_changed' && e.payload.holdActive === true)).toBe(true);

        asUser(r.owner);
        for (let i = 0; i < 3; i += 1) await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        const queued = await ticketsOf(tabId);
        expect(queued.map((t) => t.status)).toEqual(['HELD', 'HELD', 'HELD']);
        asUser(r.chef);
        expect((await api.settings()).body.settings.queuedCount).toBe(3);

        const one = await api.release({ orderIds: [queued[0].id] });
        expect(one.status).toBe(200);
        expect(one.body.released.map((o) => [o.id, o.status, o.releasedById])).toEqual([[queued[0].id, 'NEW', r.chef.id]]);
        expect(one.body.released[0].items[0].status).toBe('NEW');

        const off = await api.hold({ on: false });
        expect(off.body.released.map((o) => o.id).sort()).toEqual([queued[1].id, queued[2].id].sort());
        expect(off.body.settings.hold.holdActive).toBe(false);
        expect((await ticketsOf(tabId)).map((t) => t.status)).toEqual(['NEW', 'NEW', 'NEW']);

        // Off without releasing keeps the queue.
        await api.hold({ on: true });
        asUser(r.owner);
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        asUser(r.chef);
        const kept = await api.hold({ on: false, releaseQueued: false });
        expect(kept.body.released).toEqual([]);
        expect(kept.body.settings.queuedCount).toBe(1);
        // A ticket confirmed or added now goes straight in.
        asUser(r.owner);
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        expect((await ticketsOf(tabId)).at(-1).status).toBe('NEW');
    });

    test('admitting one ticket requires the reviewed branch and revision and leaves waiter courses alone', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        await api.setRouting('AUTO');
        const tabId = await customerTab(r);
        await api.hold({ on: true });
        for (let i = 0; i < 2; i += 1) await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        const [first, second] = await ticketsOf(tabId);
        const reviewed = { orderIds: [first.id], locationId: r.location.id, expectedUpdatedAt: first.updatedAt.toISOString() };
        asUser(r.chef);
        for (const bad of [{ orderIds: [] }, { orderIds: null }, { ...reviewed, expectedUpdatedAt: 'bad' },
            { ...reviewed, orderIds: [first.id, second.id] }, { ...reviewed, locationId: undefined }]) {
            expect((await api.release(bad)).status).toBe(400);
        }
        for (const stale of [{ locationId: r.otherBranch.id }, { locationId: null }, { expectedUpdatedAt: new Date(0).toISOString() }]) {
            expect((await api.release({ ...reviewed, ...stale })).body).toMatchObject({ released: [], skipped: 1 });
        }
        const held = await db.kitchenOrder.update({ where: { id: second.id }, data: { courseHeldAt: new Date() } });
        expect((await api.release({ orderIds: [second.id] })).body).toMatchObject({ released: [], skipped: 1 });
        expect((await api.release(reviewed)).body).toMatchObject({ skipped: 0, released: [
            { id: first.id, status: 'NEW', locationId: r.location.id, courseHeldAt: null },
        ] });
        expect((await api.release(reviewed)).body).toMatchObject({ released: [], skipped: 1 });
        expect(await db.kitchenOrder.findUnique({ where: { id: second.id } })).toMatchObject({
            status: 'HELD', courseHeldAt: held.courseHeldAt,
        });
    });

    test('a branch hold holds that branch only; a business-wide release leaves a held branch alone', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        await api.setRouting('AUTO');
        const osu = await customerTab(r);
        asUser(r.owner);
        const labone = (await api.openTab({ walkIn: true, currency: 'GHS', locationId: r.otherBranch.id, tableId: r.otherTable.id })).body.id;

        asUser(r.chef);
        const branch = await api.hold({ on: true, locationId: r.otherBranch.id });
        expect(branch.body.settings.hold).toMatchObject({ holdActive: true, businessWide: false, locationId: r.otherBranch.id });
        asUser(r.owner);
        await api.staffAdd(osu, { productId: r.jollof.id, quantity: 1 });
        await api.staffAdd(labone, { productId: r.jollof.id, quantity: 1 });
        expect((await ticketsOf(osu))[0].status).toBe('NEW');
        expect((await ticketsOf(labone))[0].status).toBe('HELD');

        asUser(r.chef);
        const everywhere = await api.release({});
        expect(everywhere.body.released).toEqual([]);
        const there = await api.release({ locationId: r.otherBranch.id });
        expect(there.body.released).toHaveLength(1);

        // A location of another business is not a scope.
        const stranger = await seedRestaurant();
        const foreign = await api.hold({ on: true, locationId: stranger.location.id });
        expect(foreign.status).toBe(404);
    });

    test('two staff releasing, or confirming, at the same time move each ticket exactly once', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        await api.setRouting('AUTO');
        const tabId = await customerTab(r);
        asUser(r.chef);
        await api.hold({ on: true });
        asUser(r.owner);
        for (let i = 0; i < 4; i += 1) await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });

        asUser(r.chef);
        const [a, b] = await Promise.all([api.release({}), api.release({})]);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        const releasedIds = [...a.body.released, ...b.body.released].map((o) => o.id);
        expect(releasedIds).toHaveLength(4);
        expect(new Set(releasedIds).size).toBe(4);

        // Named release racing a release-all.
        asUser(r.owner);
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        const lastHeld = (await ticketsOf(tabId)).at(-1);
        asUser(r.chef);
        const [named, all] = await Promise.all([api.release({ orderIds: [lastHeld.id] }), api.release({})]);
        expect(named.body.released.length + all.body.released.length).toBe(1);
        expect(named.body.released.length + named.body.skipped).toBe(1);

        // Confirm racing confirm (CONFIRM routing).
        asUser(r.owner);
        await api.setRouting('CONFIRM');
        await api.hold({ on: false });
        await api.staffAdd(tabId, { productId: r.suya.id, quantity: 1 });
        const pending = (await ticketsOf(tabId)).at(-1);
        expect(pending.status).toBe('PENDING');
        asUser(r.waiter);
        const outcomes = await Promise.all([api.confirm(pending.id), api.confirm(pending.id), api.confirmTab(tabId)]);
        const moved = outcomes.filter((o) => o.status === 200 && (o.body.order || (o.body.confirmed && o.body.confirmed.length)));
        expect(moved).toHaveLength(1);
        expect((await db.kitchenOrder.findUnique({ where: { id: pending.id } })).status).toBe('NEW');
    });

    test('confirming while the kitchen is on hold queues the ticket', async () => {
        const r = await seedRestaurant();
        const tabId = await customerTab(r);
        asUser(r.owner);
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        await api.hold({ on: true });
        const [pending] = await ticketsOf(tabId);
        asUser(r.waiter);
        const confirmed = await api.confirm(pending.id);
        expect(confirmed.body.order.status).toBe('HELD');
        expect(await statesOf(tabId)).toEqual({ Jollof: 'HELD' });
    });

    test('"out" from the kitchen cancels the line, takes it off the bill and sells the dish out at once', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        await api.setRouting('AUTO');
        const tabId = await customerTab(r);
        asUser(r.customer);
        const line = await api.customerAdd(tabId, { productId: r.suya.id, quantity: 1 });
        const [ticket] = await ticketsOf(tabId);

        asUser(r.chef);
        const out = await api.out(ticket.id, ticket.items[0].id);
        expect(out.status).toBe(200);
        expect(out.body.product).toMatchObject({ id: r.suya.id, isAvailable: false });
        expect(out.body.order.status).toBe('CANCELLED');
        expect(out.body.removedTabItemId).toBe(line.body.item.id);
        expect((await db.businessProduct.findUnique({ where: { id: r.suya.id } })).isAvailable).toBe(false);
        expect(io.sent.some((e) => e.event === 'menu_item_availability' && e.payload.productId === r.suya.id && e.payload.isAvailable === false)).toBe(true);

        // Sold out: the customer can no longer order it.
        asUser(r.customer);
        const refused = await api.customerAdd(tabId, { productId: r.suya.id, quantity: 1 });
        expect(refused.status).toBe(409);
        expect(refused.body.code).toBe('ITEM_SOLD_OUT');
    });

    test('rights: waiter confirms and serves but cannot hold or set routing; chef cannot set routing; cashier runs the tab; other businesses reach nothing', async () => {
        const r = await seedRestaurant();
        const tabId = await customerTab(r);
        asUser(r.owner);
        await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 });
        const [pending] = await ticketsOf(tabId);

        asUser(r.waiter);
        expect((await api.hold({ on: true })).status).toBe(403);
        expect((await api.release({})).status).toBe(403);
        expect((await api.setRouting('AUTO')).status).toBe(403);
        expect((await api.settings()).status).toBe(200);
        asUser(r.chef);
        expect((await api.setRouting('AUTO')).status).toBe(403);
        expect((await api.hold({ on: true })).status).toBe(200);
        expect((await api.hold({ on: false })).status).toBe(200);

        asUser(r.cashier);
        expect((await api.board()).status).toBe(200);
        expect((await api.staffAdd(tabId, { productId: r.jollof.id, quantity: 1 })).status).toBe(200);
        expect((await api.confirm(pending.id)).status).toBe(200);
        expect((await api.hold({ on: true })).status).toBe(403);

        const other = await seedRestaurant();
        asUser(other.owner);
        const ticket = (await ticketsOf(tabId)).at(-1);
        expect((await api.confirm(ticket.id)).status).toBe(404);
        expect((await api.decline(ticket.id)).status).toBe(404);
        expect((await api.release({ orderIds: [ticket.id] })).body.released).toEqual([]);
        expect((await db.kitchenOrder.findUnique({ where: { id: ticket.id } })).status).toBe('PENDING');

        asUser(r.waiter);
        expect((await api.setRouting('SOMETIMES')).status).toBe(403);
        asUser(r.owner);
        const bad = await api.setRouting('SOMETIMES');
        expect(bad.status).toBe(400);
        expect(bad.body.code).toBe('INVALID_INPUT');
    });

    test('socket joins are checked against the database', async () => {
        const r = await seedRestaurant();
        const tabId = await customerTab(r);
        const other = await seedRestaurant();
        const { authorizeKitchen, authorizeTab, authorizeTable } = live._internal;

        expect(await authorizeKitchen(db, r.waiter.id, {})).toMatchObject({ ok: true, rooms: [`biz_${r.profile.id}_kitchen`] });
        expect(await authorizeKitchen(db, r.chef.id, { locationId: r.location.id })).toMatchObject({ ok: true, rooms: [`biz_${r.profile.id}_loc_${r.location.id}_kitchen`] });
        expect(await authorizeKitchen(db, r.chef.id, { locationId: other.location.id })).toEqual({ ok: false, code: 'NOT_FOUND' });
        expect(await authorizeKitchen(db, r.customer.id, {})).toEqual({ ok: false, code: 'FORBIDDEN' });

        expect(await authorizeTab(db, r.customer.id, { tabId })).toMatchObject({ ok: true, rooms: [`dinein_tab_${tabId}`] });
        expect(await authorizeTab(db, r.waiter.id, { tabId })).toMatchObject({ ok: true });
        expect(await authorizeTab(db, other.owner.id, { tabId })).toEqual({ ok: false, code: 'NOT_FOUND' });
        expect(await authorizeTab(db, other.customer.id, { tabId })).toEqual({ ok: false, code: 'NOT_FOUND' });

        expect(await authorizeTable(db, r.waiter.id, { tableId: r.table.id })).toMatchObject({ ok: true });
        expect(await authorizeTable(db, r.chef.id, { tableId: r.table.id })).toEqual({ ok: false, code: 'NOT_FOUND' });
        expect(await authorizeTable(db, other.owner.id, { tableId: r.table.id })).toEqual({ ok: false, code: 'NOT_FOUND' });
    });
});
