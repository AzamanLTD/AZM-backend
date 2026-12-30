/**
 * The waiter's floor on real PostgreSQL through the real routers (2026-12-08).
 *
 * WHAT THIS PROVES
 *   • a waiter's floor lists every open table with what needs them: dishes
 *     waiting for their confirmation, dishes ready on the pass, the running
 *     cedi total (a legacy USDC tab says unknown, never a USDC figure);
 *   • a waiter seats guests from the phone (a cedi tab, theirs at once), takes
 *     a free table, gives it back; two waiters taking one table at the same
 *     time leave it with exactly one of them;
 *   • only restaurant.floor.assign gives a table to someone else, and only to
 *     someone who waits tables here;
 *   • the waiter adds dishes, confirms them to the kitchen (all, or one
 *     ticket), declines one, and marks dishes served once they are ready;
 *   • the table's waiter is buzzed (their own room) when its dishes are ready
 *     and when a dish waits for their confirmation;
 *   • restaurant.floor.serve alone is enough; a chef (kitchen rights only) and
 *     staff of another business reach nothing.
 */
const request = require('supertest');
const express = require('express');

jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => {
        const as = req.headers['x-test-user'];
        req.user = as ? { id: Number(as) } : global.__WF_USER__;
        next();
    },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => {
    const actual = jest.requireActual('../middleware/banGuardMiddleware');
    return { ...actual, protectActive: (_req, _res, next) => next() };
});
jest.mock('../middleware/requireKyc', () => ({ requireKyc: () => (_req, _res, next) => next() }));
jest.mock('../middleware/require2FA', () => ({ require2FA: () => (_req, _res, next) => next() }));
jest.mock('../utils/firebaseService', () => ({ sendPushNotification: jest.fn(async () => undefined) }));

const { PrismaClient } = require('@prisma/client');
const dineInRoutes = require('../routes/dineInRoutes');
const businessOSRoutes = require('../routes/businessOSRoutes');
const priceService = require('../services/businessPriceService');
const live = require('../src/sockets/liveChannels');
const buzz = require('../services/dineInWaiterBuzz');
const { sendPushNotification } = require('../utils/firebaseService');
const { EMPLOYEE_ROLE_TEMPLATES } = require('../config/permissionTemplates');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[waiter-floor] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

function recordingIO() {
    const sent = [];
    const target = (rooms) => ({
        to: (room) => target([...rooms, room]),
        emit: (event, payload) => { sent.push({ rooms, event, payload }); },
    });
    return { sent, to: (room) => target([room]) };
}

run('the waiter\'s floor (real PostgreSQL)', () => {
    let db;
    let app;
    let io;
    let seq = 0;

    const NAME = 'WaiterFloor Test';
    const USER = 'wfloor-user';
    const asUser = (user) => { global.__WF_USER__ = user ? { id: user.id } : null; };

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
        await cleanup();
        await db.$disconnect();
    });

    async function cleanup() {
        global.__WF_USER__ = null;
        const profiles = await db.businessProfile.findMany({ where: { businessName: { startsWith: NAME } }, select: { id: true } });
        const ids = profiles.map((p) => p.id);
        if (ids.length) {
            await db.kitchenOrder.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.dineInTab.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.kitchenControl.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.shift.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessEmployee.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessRole.deleteMany({ where: { businessProfileId: { in: ids }, key: 'KDS_TIMING_TEST' } });
            await db.businessTable.deleteMany({ where: { location: { businessProfileId: { in: ids } } } });
            await db.businessPrice.deleteMany({ where: { businessProduct: { businessProfileId: { in: ids } } } }).catch(() => null);
            await db.businessProduct.deleteMany({ where: { businessProfileId: { in: ids } } });
            await db.businessLocation.deleteMany({ where: { businessProfileId: { in: ids } } });
        }
        await db.businessProfile.deleteMany({ where: { businessName: { startsWith: NAME } } });
        await db.user.deleteMany({ where: { username: { startsWith: USER } } });
    }

    beforeEach(async () => {
        await cleanup();
        io = recordingIO();
        live.setLiveIO(io);
        buzz._internal.sent.clear();
        sendPushNotification.mockClear();
    });

    async function seedUser(tag, extra = {}) {
        seq += 1;
        const stamp = `${Date.now()}-${seq}`;
        return db.user.create({
            data: {
                username: `${USER}-${tag}${stamp}`,
                email: `wfloor-${tag}${stamp}@t.test`,
                password: 'x',
                azamanId: `AZM-${String(700000000 + (Date.now() % 100000000) + seq).slice(-9)}`,
                ...extra,
            },
        });
    }

    async function employ(profile, role, permissions = EMPLOYEE_ROLE_TEMPLATES[role].permissions, extra = {}) {
        const user = await seedUser(role.toLowerCase(), extra);
        await db.businessEmployee.create({ data: { businessProfileId: profile.id, userId: user.id, role, permissions } });
        return user;
    }

    async function seedRestaurant() {
        seq += 1;
        const owner = await seedUser('o');
        const profile = await db.businessProfile.create({
            data: {
                userId: owner.id,
                businessName: `${NAME} ${Date.now()}-${seq}`,
                bizId: `BIZ-WFL-${seq}-${String(Date.now()).slice(-6)}`,
                category: 'FOOD_BEVERAGE',
                kybStatus: 'VERIFIED',
                isVerified: true,
            },
        });
        const location = await db.businessLocation.create({
            data: { businessProfileId: profile.id, label: 'Osu', address: 'Accra', latitude: 5.55, longitude: -0.18 },
        });
        const t4 = await db.businessTable.create({ data: { locationId: location.id, label: 'T4', metadata: { seats: 6 } } });
        const t5 = await db.businessTable.create({ data: { locationId: location.id, label: 'T5' } });
        const product = async (name, priceGhs) => {
            seq += 1;
            const row = await db.businessProduct.create({
                data: { businessProfileId: profile.id, name, priceUsdc: '999', slug: `wfloor-${Date.now()}-${seq}` },
            });
            await db.$transaction((tx) => priceService.setPrice(tx, {
                businessProductId: row.id, amountGhs: priceGhs, confirmedByType: 'BUSINESS', confirmedById: String(owner.id),
            }));
            return row;
        };
        const jollof = await product('Jollof', '35.00');
        const suya = await product('Suya', '40.50');
        const customer = await seedUser('c');
        const waiter = await employ(profile, 'WAITER', EMPLOYEE_ROLE_TEMPLATES.WAITER.permissions, { fcmToken: 'tok-waiter' });
        const employee = await db.businessEmployee.findFirstOrThrow({
            where: { businessProfileId: profile.id, userId: waiter.id },
        });
        const start = new Date();
        await db.shift.create({ data: {
            businessProfileId: profile.id, userId: waiter.id, employeeId: employee.id, locationId: location.id,
            shiftDate: start, startTime: start, endTime: new Date(start.getTime() + 3600000),
            clockInTime: start, status: 'CLOCKED_IN',
        } });
        const waiter2 = await employ(profile, 'WAITER');
        // Only the new right: no dine-in management at all.
        const floorOnly = await employ(profile, 'STAFF', ['shifts.view', 'restaurant.floor.serve']);
        const chef = await employ(profile, 'CHEF');
        const manager = await employ(profile, 'SUPERVISOR');
        return { owner, profile, location, t4, t5, jollof, suya, customer, waiter, waiter2, floorOnly, chef, manager };
    }

    const api = {
        floor: () => request(app).get('/api/dine-in/floor'),
        open: (body) => request(app).post('/api/dine-in/floor/tabs').send(body),
        table: (tabId) => request(app).get(`/api/dine-in/floor/tabs/${tabId}`),
        claim: (tabId) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/claim`).send({}),
        release: (tabId) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/release`).send({}),
        assign: (tabId, waiterUserId) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/assign`).send({ waiterUserId }),
        add: (tabId, body) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/items`).send(body),
        confirm: (tabId, body = {}) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/confirm`).send(body),
        decline: (tabId, orderId) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/tickets/${orderId}/decline`).send({}),
        served: (tabId, body = {}) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/served`).send(body),
        staffOpen: (body) => request(app).post('/api/dine-in/tabs').send(body),
        bump: (id) => request(app).post(`/api/business-os/restaurant/kds/${id}/bump`).send({}),
        setRouting: (kitchenRouting) => request(app).put('/api/business-os/restaurant/kitchen/settings').send({ kitchenRouting }),
    };

    const ticketsOf = (tabId) => db.kitchenOrder.findMany({ where: { dineInTabId: tabId }, include: { items: true }, orderBy: { createdAt: 'asc' } });

    test('an amended instruction pauses cooking until a cook acknowledges the exact change', async () => {
        const r = await seedRestaurant();
        asUser(r.waiter);
        const opened = await api.open({ tableId: r.t4.id, customerAzamanId: r.customer.azamanId });
        const { tabId } = opened.body.table;
        expect((await api.add(tabId, { productId: r.jollof.id, quantity: 1, note: 'No garnish' })).status).toBe(201);
        expect((await api.confirm(tabId)).status).toBe(200);
        const [ticket] = await ticketsOf(tabId);
        const path = '/api/business-os/restaurant/kds/' + ticket.id;
        const adjust = (snapshot, note) => request(app).patch(path + '/instructions' +
            (note === undefined ? '/acknowledge' : '')).send({
            locationId: r.location.id, expectedUpdatedAt: snapshot.updatedAt, note,
        });
        expect((await adjust(ticket, 'No pepper')).status).toBe(403);
        asUser(r.chef);
        expect((await api.bump(ticket.id)).status).toBe(200);
        const [cooking] = await ticketsOf(tabId);
        expect((await adjust(ticket, 'Older note')).status).toBe(409);
        const results = await Promise.all([adjust(cooking, 'No pepper'), adjust(cooking, 'No pepper')]);
        expect(results.map(x => x.status).sort()).toEqual([200, 409]);
        const saved = results.find(x => x.status === 200).body.order;
        expect(saved).toMatchObject({
            id: ticket.id, needsInstructionReview: true,
            specialInstructions: [ticket.specialInstructions, 'No pepper'].filter(Boolean).join('\n'),
        });
        expect((await api.bump(ticket.id)).status).toBe(409);
        expect((await adjust(saved, 'Other change')).status).toBe(409);
        expect((await adjust(cooking)).status).toBe(409);
        asUser(r.waiter);
        expect((await adjust(saved)).status).toBe(403);
        asUser(r.chef);
        const read = await adjust(saved);
        expect(read.body).toMatchObject({ success: true, order: {
            id: ticket.id, needsInstructionReview: false, specialInstructions: saved.specialInstructions,
        } });
        expect((await adjust(saved)).status).toBe(409);
        const [reviewed] = await ticketsOf(tabId);
        expect(reviewed).toMatchObject({ status: 'PREPARING', instructionChangedById: r.chef.id,
            instructionAcknowledgedById: r.chef.id, instructionAcknowledgedAt: expect.any(Date) });
        expect((await api.bump(ticket.id)).status).toBe(200);
        const [ready] = await ticketsOf(tabId);
        expect(ready.status).toBe('READY');
        expect((await adjust(ready, 'After service')).status).toBe(409);
    });

    test('only one chef estimate wins and the assigned waiter sees it until the dish is ready', async () => {
        const r = await seedRestaurant();
        asUser(r.waiter);
        const opened = await api.open({ tableId: r.t4.id, customerAzamanId: r.customer.azamanId });
        const { tabId } = opened.body.table;
        expect((await api.add(tabId, { productId: r.jollof.id, quantity: 2, note: 'Private note' })).status).toBe(201);
        expect((await api.confirm(tabId)).status).toBe(200);
        const [ticket] = await ticketsOf(tabId);
        await db.kitchenOrderItem.create({ data: {
            kitchenOrderId: ticket.id, name: 'Withdrawn dish', quantity: 1, status: 'CANCELLED', modifiers: [],
        } });
        const revise = (minutesFromNow, extra = {}) => request(app)
            .patch(`/api/business-os/restaurant/kds/${ticket.id}/estimate`)
            .send({ locationId: r.location.id, minutesFromNow, expectedUpdatedAt: ticket.updatedAt.toISOString(), ...extra });
        const attention = () => request(app).get('/api/dine-in/floor/attention').set('x-azaman-business', r.profile.id);
        expect((await revise(5)).status).toBe(403);
        asUser(r.chef);
        expect((await revise(5, { locationId: null })).status).toBe(409);
        expect((await revise(0)).status).toBe(400);
        const pushesBefore = sendPushNotification.mock.calls.length;
        const edits = await Promise.all([revise(10), revise(25)]);
        expect(edits.map(e => e.status).sort()).toEqual([200, 409]);
        const { order } = edits.find(e => e.status === 200).body;
        const notices = () => io.sent.filter(e => e.event === 'waiter_estimate_changed');
        expect(notices()).toEqual([{
            rooms: ['user_' + r.waiter.id], event: 'waiter_estimate_changed',
            payload: { businessProfileId: r.profile.id },
        }]);
        expect(sendPushNotification).toHaveBeenCalledTimes(pushesBefore);
        const [updated] = await ticketsOf(tabId);
        expect(updated).toMatchObject({ status: 'NEW', sentAt: ticket.sentAt, prepTimeMinutes: order.prepTimeMinutes });
        asUser(r.waiter);
        expect((await attention()).body.estimates).toEqual([{
            tabId, tableName: 'T4', ticketId: ticket.id, ticketNumber: ticket.ticketNumber,
            readyBy: new Date(+ticket.sentAt + order.prepTimeMinutes * 60000).toISOString(),
            dishes: [{ name: 'Jollof', quantity: 2 }],
        }]);
        expect((await api.table(tabId)).body.table.lines[0].estimatedReadyAt)
            .toBe(new Date(+ticket.sentAt + order.prepTimeMinutes * 60000).toISOString());
        asUser(r.chef);
        expect((await api.bump(ticket.id)).status).toBe(200);
        const ready = await api.bump(ticket.id);
        expect(ready.status).toBe(200);
        expect((await revise(5, { expectedUpdatedAt: ready.body.order.updatedAt })).status).toBe(409);
        expect(notices()).toHaveLength(1);
        asUser(r.waiter);
        const floor = await attention();
        expect(floor.body.estimates).toBeUndefined();
        expect(floor.body.alerts).toMatchObject([{ tabId, kind: 'READY', ticketId: ticket.id }]);
        expect((await api.table(tabId)).body.table.lines[0].estimatedReadyAt).toBeNull();
    });

    test('an outlet chef losing permission during a ticket wait cannot send a second estimate', async () => {
        const r = await seedRestaurant();
        const businessProfileId = r.profile.id;
        const locationId = r.location.id;
        const right = 'restaurant.kitchen.manage';
        const chef = await db.businessEmployee.findFirstOrThrow({ where: { businessProfileId, userId: r.chef.id } });
        const role = await db.businessRole.create({ data: {
            businessProfileId, key: 'KDS_TIMING_TEST', label: 'Kitchen', permissions: [right],
        } });
        const grant = await db.employeeRoleAssignment.create({ data: {
            businessProfileId, locationId, employeeId: chef.id, roleId: role.id,
        } });
        asUser(r.waiter);
        const { tabId } = (await api.open({ tableId: r.t4.id, customerAzamanId: r.customer.azamanId })).body.table;
        expect((await api.add(tabId, { productId: r.jollof.id, quantity: 1 })).status).toBe(201);
        expect((await api.confirm(tabId)).status).toBe(200);
        const [ticket] = await ticketsOf(tabId);
        asUser(r.chef);
        const revise = (minutesFromNow, expectedUpdatedAt) => request(app)
            .patch(`/api/business-os/restaurant/kds/${ticket.id}/estimate`)
            .send({ locationId, minutesFromNow, expectedUpdatedAt });
        const first = await revise(5, ticket.updatedAt.toISOString());
        expect(first.status).toBe(200);
        const [accepted] = await ticketsOf(tabId);
        const notices = () => io.sent.filter(e => e.event === 'waiter_estimate_changed');
        expect(notices()).toHaveLength(1);
        let pending;
        await db.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "KitchenOrder" WHERE id = ${ticket.id} FOR UPDATE`;
            pending = Promise.resolve(revise(20, accepted.updatedAt.toISOString()));
            // Wait for the actual HTTP write to contend for this ticket,
            // then change the role before letting the request proceed.
            const deadline = Date.now() + 6000;
            for (;;) {
                const [state] = await tx.$queryRaw`
                    SELECT EXISTS (
                        SELECT 1 FROM pg_locks
                        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                    ) AS blocked`;
                if (state.blocked) break;
                if (Date.now() > deadline) throw new Error('Estimate did not contend for the ticket');
                await new Promise(resolve => setTimeout(resolve, 15));
            }
            await tx.employeeRoleAssignment.update({ where: { id: grant.id }, data: { revokes: [right] } });
        }, { timeout: 10000 });
        expect(await pending).toMatchObject({ status: 403, body: { success: false, code: 'WORK_ACCESS_CHANGED' } });
        expect((await revise(20, accepted.updatedAt.toISOString())).status).toBe(403);
        expect((await ticketsOf(tabId))[0]).toEqual(accepted);
        expect(notices()).toHaveLength(1);
    }, 15000);

    test('serving a whole ticket checks the waiter grant before advancing any dish', async () => {
        const r = await seedRestaurant();
        const businessProfileId = r.profile.id;
        asUser(r.waiter);
        const { tabId } = (await api.open({ tableId: r.t4.id, customerAzamanId: r.customer.azamanId })).body.table;
        expect((await api.add(tabId, { productId: r.jollof.id, quantity: 1 })).status).toBe(201);
        expect((await api.confirm(tabId)).status).toBe(200);
        const [ticket] = await ticketsOf(tabId);
        asUser(r.chef);
        expect((await api.bump(ticket.id)).status).toBe(200);
        expect((await api.bump(ticket.id)).status).toBe(200);
        const [ready] = await ticketsOf(tabId);
        expect(ready).toMatchObject({ status: 'READY', items: [{ status: 'NEW' }] });

        const waiter = await db.businessEmployee.findFirstOrThrow({ where: { businessProfileId, userId: r.waiter.id } });
        const role = await db.businessRole.create({ data: {
            businessProfileId, key: 'KDS_TIMING_TEST', label: 'Read the pass', permissions: ['restaurant.kitchen.view'],
        } });
        const grant = await db.employeeRoleAssignment.create({ data: {
            businessProfileId, employeeId: waiter.id, roleId: role.id,
        } });
        asUser(r.waiter);
        const denied = await api.served(tabId, { authority: { actor: { id: r.owner.id } } });
        expect(denied).toMatchObject({ status: 403, body: { code: 'WORK_ACCESS_CHANGED' } });
        expect(await ticketsOf(tabId)).toEqual([ready]);
        await db.employeeRoleAssignment.update({ where: { id: grant.id }, data: { grants: ['restaurant.floor.serve'] } });
        expect((await api.served(tabId)).status).toBe(200);
        expect((await ticketsOf(tabId))[0]).toMatchObject({ status: 'SERVED', items: [{ status: 'SERVED' }] });
    });

    test('a held course loses its previous kitchen estimate when sent again', async () => {
        const r = await seedRestaurant();
        asUser(r.waiter);
        const opened = await api.open({ tableId: r.t4.id, customerAzamanId: r.customer.azamanId });
        const { tabId } = opened.body.table;
        const added = await api.add(tabId, { productId: r.jollof.id, quantity: 1 });
        const line = added.body.table.lines[0].tabItemId;
        expect((await api.confirm(tabId)).status).toBe(200);
        const [ticket] = await ticketsOf(tabId);
        asUser(r.chef);
        const edit = await request(app).patch(`/api/business-os/restaurant/kds/${ticket.id}/estimate`)
            .send({ locationId: r.location.id, minutesFromNow: 10, expectedUpdatedAt: ticket.updatedAt.toISOString() });
        expect(edit.status).toBe(200);
        asUser(r.waiter);
        for (const action of ['hold', 'fire']) {
            const result = await request(app).post(`/api/dine-in/floor/tabs/${tabId}/lines/${line}/${action}`).send({});
            expect(result.status).toBe(200);
            expect(result.body.table.lines[0].estimatedReadyAt).toBeNull();
        }
        expect((await ticketsOf(tabId))[0]).toMatchObject({ status: 'NEW', prepTimeMinutes: null });
    });

    test('a waiter seats a table from the phone, takes the order, confirms it, and serves what is ready', async () => {
        const r = await seedRestaurant();
        asUser(r.waiter);

        const empty = await api.floor();
        expect(empty.status).toBe(200);
        expect(empty.body.floor).toMatchObject({ me: { userId: r.waiter.id }, canAssign: false, tables: [] });
        expect(empty.body.floor.waiters).toBeUndefined();
        expect(empty.body.floor.freeTables.map((t) => t.label)).toEqual(['T4', 'T5']);
        expect(empty.body.floor.freeTables[0].seats).toBe(6);
        expect(empty.body.floor.freeTables[1].seats).toBeNull();

        const opened = await api.open({ tableId: r.t4.id, customerAzamanId: r.customer.azamanId });
        expect(opened.status).toBe(201);
        const tabId = opened.body.table.tabId;
        expect(opened.body.table).toMatchObject({ mine: true, waiter: { id: r.waiter.id }, currency: 'GHS', totalGhs: '0.00', table: { label: 'T4' } });
        expect(io.sent.some((e) => e.event === 'floor_tab_updated' && e.payload.tabId === tabId)).toBe(true);

        // The order: two jollof, one suya. CONFIRM (the default): they wait.
        expect((await api.add(tabId, { productId: r.jollof.id, quantity: 2 })).status).toBe(201);
        const added = await api.add(tabId, { productId: r.suya.id, quantity: 1 });
        expect(added.status).toBe(201);
        expect(added.body.table).toMatchObject({ totalGhs: '110.50', counts: { awaitingConfirmation: 2, ready: 0 } });
        expect(added.body.table.lines.map((l) => [l.name, l.kitchenState, l.lineTotalGhs])).toEqual([
            ['Jollof', 'AWAITING_CONFIRMATION', '70.00'],
            ['Suya', 'AWAITING_CONFIRMATION', '40.50'],
        ]);
        // The waiter is buzzed for each dish waiting for them.
        const waiting = io.sent.filter((e) => e.event === 'waiter_confirm_needed');
        expect(waiting).toHaveLength(2);
        expect(waiting[0].rooms).toEqual([`user_${r.waiter.id}`]);
        expect(waiting[0].payload.text).toBe('T4: Jollof x2 waiting for you to confirm');

        // Decline the suya, confirm the rest.
        const [jollofTicket, suyaTicket] = await ticketsOf(tabId);
        const declined = await api.decline(tabId, suyaTicket.id);
        expect(declined.status).toBe(200);
        expect(declined.body.table.lines.map((l) => l.name)).toEqual(['Jollof']);
        const confirmed = await api.confirm(tabId);
        expect(confirmed.status).toBe(200);
        expect(confirmed.body.confirmed).toEqual([jollofTicket.id]);
        expect(confirmed.body.table.lines[0].kitchenState).toBe('SENT');
        expect((await api.confirm(tabId)).body.confirmed).toEqual([]);

        // Nothing is ready yet: serving is refused with a code.
        const early = await api.served(tabId);
        expect(early.status).toBe(409);
        expect(early.body.code).toBe('NOTHING_READY');

        // The kitchen cooks it; the waiter's phone buzzes once.
        asUser(r.chef);
        expect((await api.bump(jollofTicket.id)).status).toBe(200);
        expect((await api.bump(jollofTicket.id)).status).toBe(200);
        const ready = io.sent.filter((e) => e.event === 'waiter_pass_ready');
        expect(ready).toHaveLength(1);
        expect(ready[0].rooms).toEqual([`user_${r.waiter.id}`]);
        expect(ready[0].payload).toMatchObject({ tabId, tableLabel: 'T4', text: 'T4: Jollof x2 ready' });
        expect(sendPushNotification).toHaveBeenCalledWith('tok-waiter', 'Ready on the pass', 'T4: Jollof x2 ready', expect.objectContaining({ type: 'WAITER_PASS_READY', tabId }));

        asUser(r.waiter);
        const floor = await api.floor();
        expect(floor.body.floor.tables[0]).toMatchObject({ tabId, mine: true, counts: { ready: 1 } });
        expect(floor.body.floor.freeTables.map((t) => t.label)).toEqual(['T5']);
        const served = await api.served(tabId);
        expect(served.status).toBe(200);
        expect(served.body.served).toHaveLength(1);
        expect(served.body.table.lines[0].kitchenState).toBe('SERVED');
        expect((await ticketsOf(tabId))[0].status).toBe('SERVED');
        // A second tap changes nothing.
        const again = await api.served(tabId, { items: served.body.served });
        expect(again.status).toBe(200);
    });

    test('taking, giving back and giving tables: one waiter per table, assign needs its own right', async () => {
        const r = await seedRestaurant();
        // A table the counter opened: nobody's yet.
        asUser(r.owner);
        const counter = await api.staffOpen({ customerAzamanId: r.customer.azamanId, currency: 'GHS', locationId: r.location.id, tableId: r.t5.id });
        expect(counter.status).toBe(201);
        const tabId = counter.body.id;

        asUser(r.waiter);
        expect((await api.floor()).body.floor.tables[0]).toMatchObject({ tabId, waiter: null, mine: false });

        // Two waiters take it at the same moment: exactly one gets it.
        const claimAs = (u) => request(app).post(`/api/dine-in/floor/tabs/${tabId}/claim`).set('x-test-user', String(u.id)).send({});
        const [a, b] = await Promise.all([claimAs(r.waiter), claimAs(r.waiter2)]);
        const statuses = [a.status, b.status].sort();
        expect(statuses).toEqual([200, 409]);
        const loser = a.status === 409 ? a : b;
        expect(loser.body.code).toBe('TAB_HAS_WAITER');
        const row = await db.dineInTab.findUnique({ where: { id: tabId }, select: { waiterUserId: true } });
        expect([r.waiter.id, r.waiter2.id]).toContain(row.waiterUserId);
        const holder = row.waiterUserId === r.waiter.id ? r.waiter : r.waiter2;
        const other = holder === r.waiter ? r.waiter2 : r.waiter;

        // Taking your own table again changes nothing; the other cannot give it back.
        asUser(holder);
        expect((await api.claim(tabId)).status).toBe(200);
        asUser(other);
        const notYours = await api.release(tabId);
        expect(notYours.status).toBe(409);
        expect(notYours.body.code).toBe('NOT_YOUR_TABLE');
        // A waiter cannot give tables to others.
        expect((await api.assign(tabId, other.id)).status).toBe(403);

        // A supervisor (restaurant.floor.assign) gives it to the other waiter.
        asUser(r.manager);
        const mgrFloor = await api.floor();
        expect(mgrFloor.status).toBe(200);
        expect(mgrFloor.body.floor.canAssign).toBe(true);
        const names = mgrFloor.body.floor.waiters.map((w) => w.id);
        expect(names).toEqual(expect.arrayContaining([r.owner.id, r.waiter.id, r.waiter2.id, r.floorOnly.id]));
        expect(names).not.toContain(r.chef.id);
        const given = await api.assign(tabId, other.id);
        expect(given.status).toBe(200);
        expect(given.body.table.waiter.id).toBe(other.id);
        // Not to the chef: they do not wait tables.
        const toChef = await api.assign(tabId, r.chef.id);
        expect(toChef.status).toBe(422);
        expect(toChef.body.code).toBe('NOT_A_WAITER');
        // To nobody.
        expect((await api.assign(tabId, null)).body.table.waiter).toBeNull();

        // The waiter gives a table back.
        asUser(other);
        expect((await api.claim(tabId)).status).toBe(200);
        const back = await api.release(tabId);
        expect(back.status).toBe(200);
        expect(back.body.table.waiter).toBeNull();
    });

    test('rights: floor.serve alone runs a table; a chef and another business reach nothing', async () => {
        const r = await seedRestaurant();
        const other = await seedRestaurant();

        asUser(r.floorOnly);
        const opened = await api.open({ tableId: r.t4.id, walkIn: true, guestLabel: 'Ama' });
        expect(opened.status).toBe(201);
        const tabId = opened.body.table.tabId;
        expect(opened.body.table).toMatchObject({ walkIn: true, guestLabel: 'Ama', guestCount: 0 });
        expect((await api.add(tabId, { productId: r.jollof.id, quantity: 1 })).status).toBe(201);
        expect((await api.confirm(tabId)).status).toBe(200);

        asUser(r.chef);
        expect((await api.floor()).status).toBe(403);
        expect((await api.claim(tabId)).status).toBe(403);

        asUser(other.waiter);
        expect((await api.table(tabId)).status).toBe(404);
        expect((await api.claim(tabId)).status).toBe(404);
        expect((await api.add(tabId, { productId: r.jollof.id })).status).toBe(404);
        const theirFloor = await api.floor();
        expect(theirFloor.body.floor.tables).toEqual([]);
        // Another business's dish cannot go on this business's tab either.
        asUser(r.waiter);
        expect((await api.add(tabId, { productId: other.jollof.id })).status).toBe(400);
    });

    test('the menu on the phone: cedi prices, sold out and unpriced dishes said as they are', async () => {
        const r = await seedRestaurant();
        const soups = await db.catalogSection.create({ data: { businessProfileId: r.profile.id, name: 'Soups', displayOrder: 1, station: 'HOT' } });
        await db.businessProduct.update({ where: { id: r.suya.id }, data: { catalogSectionId: soups.id, isAvailable: false } });
        await db.businessProduct.create({ data: { businessProfileId: r.profile.id, name: 'Banku', priceUsdc: '2', slug: `wfloor-nop-${Date.now()}` } });
        asUser(r.waiter);
        const res = await request(app).get('/api/dine-in/floor/menu');
        expect(res.status).toBe(200);
        const { sections } = res.body.menu;
        expect(sections.map((s) => s.name)).toEqual(['Soups', 'More']);
        expect(sections[0].dishes).toEqual([expect.objectContaining({ name: 'Suya', priceGhs: '40.50', soldOut: true })]);
        const more = Object.fromEntries(sections[1].dishes.map((d) => [d.name, d]));
        expect(more.Jollof).toMatchObject({ priceGhs: '35.00', soldOut: false });
        expect(more.Banku.priceGhs).toBeNull();
        expect(JSON.stringify(res.body)).not.toMatch(/usdc/i);
        asUser(r.chef);
        expect((await request(app).get('/api/dine-in/floor/menu')).status).toBe(403);
    });

    test('a legacy USDC tab shows no amount (unknown), never a USDC figure', async () => {
        const r = await seedRestaurant();
        asUser(r.owner);
        const opened = await api.staffOpen({ customerAzamanId: r.customer.azamanId, locationId: r.location.id, tableId: r.t4.id });
        expect(opened.status).toBe(201);
        await request(app).post(`/api/dine-in/tabs/${opened.body.id}/items`).send({ productId: r.jollof.id, quantity: 1 });
        asUser(r.waiter);
        const floor = await api.floor();
        const t = floor.body.floor.tables.find((x) => x.tabId === opened.body.id);
        expect(t.currency).toBeNull();
        expect(t.totalGhs).toBeNull();
        expect(t.lines[0].lineTotalGhs).toBeNull();
        expect(JSON.stringify(t)).not.toMatch(/usdc/i);
    });
    test('party size: seating with covers, changing them, and the refusals', async () => {
        const r = await seedRestaurant();
        asUser(r.waiter);
        const seated = await api.open({ tableId: r.t4.id, walkIn: true, guestLabel: 'Ama', partySize: 4 });
        expect(seated.status).toBe(201);
        expect(seated.body.table).toMatchObject({ partySize: 4, guestCount: 4, mine: true });
        const tabId = seated.body.table.tabId;

        const changed = await request(app).post(`/api/dine-in/floor/tabs/${tabId}/party`).send({ partySize: 5 });
        expect(changed.status).toBe(200);
        expect(changed.body.table.guestCount).toBe(5);
        expect((await db.dineInTab.findUnique({ where: { id: tabId } })).partySize).toBe(5);

        for (const bad of [0, 100, 2.5, '3', null]) {
            const res = await request(app).post(`/api/dine-in/floor/tabs/${tabId}/party`).send({ partySize: bad });
            expect(res.status).toBe(422);
            expect(res.body.code).toBe('INVALID_PARTY_SIZE');
        }
        expect((await api.open({ tableId: r.t5.id, walkIn: true, partySize: 0 })).body.code).toBe('INVALID_PARTY_SIZE');
        expect(await db.dineInTab.count({ where: { tableId: r.t5.id } })).toBe(0);

        await db.dineInTab.update({ where: { id: tabId }, data: { status: 'CLOSED', closedAt: new Date() } });
        const closed = await request(app).post(`/api/dine-in/floor/tabs/${tabId}/party`).send({ partySize: 2 });
        expect(closed.status).toBe(409);
        expect(closed.body.code).toBe('TAB_NOT_OPEN');
    });

    test('reports: covers, table turns, sellers and sales per waiter from paid cedi bills', async () => {
        const r = await seedRestaurant();
        // Kojo seats T4 (4 people, 2 Jollof + 1 Suya); Efua seats T5 (2 people,
        // 1 Jollof); one older USDC bill is paid too.
        asUser(r.waiter);
        const a = (await api.open({ tableId: r.t4.id, walkIn: true, guestLabel: 'Ama', partySize: 4 })).body.table.tabId;
        expect((await api.add(a, { productId: r.jollof.id, quantity: 2 })).status).toBe(201);
        expect((await api.add(a, { productId: r.suya.id, quantity: 1 })).status).toBe(201);
        asUser(r.waiter2);
        const b = (await api.open({ tableId: r.t5.id, walkIn: true, guestLabel: 'Yaw', partySize: 2 })).body.table.tabId;
        expect((await api.add(b, { productId: r.jollof.id, quantity: 1 })).status).toBe(201);
        asUser(r.owner);
        const legacy = await api.staffOpen({ customerAzamanId: r.customer.azamanId, locationId: r.location.id });
        expect(legacy.status).toBe(201);

        // Paid: the bills close (as the till or the wallet would) 45 and 30
        // minutes after they opened.
        const paid = async (id, minutes, grand) => {
            const closedAt = new Date(Date.now() - 60000);
            await db.dineInTab.update({
                where: { id },
                data: { status: 'CLOSED', openedAt: new Date(closedAt.getTime() - minutes * 60000), closedAt, ...(grand ? { grandTotalGhs: grand, subtotalGhs: grand } : {}) },
            });
        };
        await paid(a, 45, '110.50');
        await paid(b, 30, '35.00');
        await paid(legacy.body.id, 20, null);
        // Still open: not in the report.
        asUser(r.waiter);
        await api.open({ walkIn: true, guestLabel: 'Kofi', partySize: 3 });

        asUser(r.manager);
        const res = await request(app).get('/api/dine-in/reports');
        expect(res.status).toBe(200);
        const rep = res.body.report;
        expect(rep).toMatchObject({
            currency: 'GHS',
            bills: 2,
            billsNotInCedi: 1,
            salesGhs: '145.50',
            covers: 6,
            averageBillGhs: '72.75',
            averagePerCoverGhs: '24.25',
        });
        expect(rep.turns).toMatchObject({ tables: 2, billsAtTables: 2, perTable: 1, averageMinutes: 38 });
        expect(rep.turns.byTable.map((t) => [t.label, t.bills, t.averageMinutes])).toEqual([['T4', 1, 45], ['T5', 1, 30]]);
        expect(rep.sellers.best.map((d) => [d.name, d.quantity, d.salesGhs])).toEqual([['Jollof', 3, '105.00'], ['Suya', 1, '40.50']]);
        expect(rep.waiters.map((w) => [w.userId, w.bills, w.covers, w.salesGhs])).toEqual([
            [r.waiter.id, 1, 4, '110.50'],
            [r.waiter2.id, 1, 2, '35.00'],
        ]);
        expect(rep.waiters[0].name).toBe(r.waiter.username);
        expect(JSON.stringify(rep)).not.toMatch(/usdc/i);

        // A range with nothing paid in it.
        const empty = await request(app).get('/api/dine-in/reports').query({ from: '2026-01-01', to: '2026-01-31' });
        expect(empty.status).toBe(200);
        expect(empty.body.report).toMatchObject({ bills: 0, salesGhs: '0.00', covers: 0 });
        expect((await request(app).get('/api/dine-in/reports').query({ from: '2026-01-01', to: '2026-12-01' })).body.code).toBe('INVALID_RANGE');

        // Rights: the owner and managers yes; a waiter (no reports right) no.
        asUser(r.owner);
        expect((await request(app).get('/api/dine-in/reports')).status).toBe(200);
        asUser(r.waiter);
        expect((await request(app).get('/api/dine-in/reports')).status).toBe(403);
    });
});
