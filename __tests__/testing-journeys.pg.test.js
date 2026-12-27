'use strict';

/**
 * Azaman's five testing businesses, walked from the first tap to the end by two
 * people: a customer with the app, and an administrator who runs the business
 * from the business portal. The whole server is up, on real PostgreSQL, and
 * everything goes through its doors. What this file walks is what the team can
 * walk on the live system: if a step needs something the starter content does
 * not have, it fails here first.
 */
jest.mock('../src/config/logger', () => {
    const quiet = { info() {}, warn() {}, error() {}, debug() {}, child: () => quiet };
    return quiet;
});
// uuid ships as ESM only, which jest does not transform.
jest.mock('uuid', () => ({ v4: () => require('node:crypto').randomUUID() }));

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const day = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);

run('the five testing businesses, from order to done (PostgreSQL)', () => {
    const jwt = require('jsonwebtoken');
    const { proofFor } = require('./helpers/adminProof');
    const { openEveryDoor } = require('./helpers/everyDoor');
    const { installPaymentHistory, removePaymentHistory } = require('./helpers/paymentHistoryDatabase');
    const { IdentityService } = require('../services/identity/identity.service');
    const { createTestingBusiness } = require('../services/testingBusinessStarter');
    const { keepTestingBusinessesReady } = require('../services/testingBusinessUpkeep');

    const stamp = Date.now().toString(36);
    const key = process.env.ENCRYPTION_KEY;
    let db; let house; let admin; let ama; let biz; let made = [];

    const person = async (tag, more = {}) => db.user.create({
        data: {
            username: `${tag}${stamp}`, displayName: tag, email: `${tag}-${stamp}@test.local`, password: 'x', kycStatus: 'VERIFIED',
            azamanId: await new IdentityService(db).generateUniqueAzamanId(db), ...more,
        },
    });
    /** One request, refused loudly unless it answers what is expected. */
    const go = async (who, method, path, body, expected = [200, 201]) => {
        const res = await house.knock(method, `/api${path}`, {
            token: jwt.sign({ id: who.id, role: who.role, tokenVersion: 0 }, process.env.JWT_SECRET),
            headers: who === admin ? { ...proofFor(admin), 'x-admin-business-id': biz.id } : {},
            body: method === 'GET' ? undefined : body || {},
        });
        if (![].concat(expected).includes(res.status)) throw new Error(`${who === admin ? 'administrator' : 'customer'} ${method} ${path} -> ${res.status} ${res.body.slice(0, 400)}`);
        return JSON.parse(res.body);
    };
    const buys = (method, path, body, expected) => go(ama, method, path, body, expected);
    const runs = (method, path, body, expected) => go(admin, method, path, body, expected);

    const open = async (vertical) => {
        const { business, starter } = await createTestingBusiness(db, { body: { vertical }, actor: admin });
        expect(starter.missing).toEqual([]);
        biz = business;
        made.push(business.id);
    };
    const thing = (name) => db.businessProduct.findFirstOrThrow({ where: { businessProfileId: biz.id, name } });
    const order = async (items, more = {}) => (await buys('POST', `/storefront/${biz.id}/checkout`, {
        currency: 'GHS', paymentMode: 'DIRECT', idempotencyKey: `${stamp}-${Math.random()}`, items, ...more,
    })).data.order;
    /** The customer says it was paid, the administrator that it arrived. */
    const pay = async (kind, id) => {
        const bill = `/external-payments/bills/${kind}/${id}`;
        const now = (await buys('GET', bill)).payment;
        expect(now).toMatchObject({ state: 'TO_PAY', test: true, notice: expect.stringMatching(/test shop/i) });
        await buys('POST', `${bill}/proof/details`, {
            version: now.version, revision: now.details.revision, amount: now.due, network: 'MTN', readBy: 'TYPED', transactionId: `4001${Math.floor(Math.random() * 1e7)}`,
        });
        const sent = (await runs('GET', bill)).payment;
        expect(sent.state).toBe('WAITING');
        const done = await runs('POST', `${bill}/review`, { version: sent.version, type: 'CONFIRM', received: sent.expected, checkedExternally: true });
        expect(done.payment.state).toBe('PAID');
        return done.payment;
    };
    const notices = async () => (await runs('GET', '/business/notifications')).notifications.map((n) => n.type);
    const cook = async (ticketId) => {
        for (let i = 0; i < 2; i += 1) await runs('POST', `/business-os/restaurant/kds/${ticketId}/bump`);
        expect((await db.kitchenOrder.findUnique({ where: { id: ticketId } })).status).toBe('READY');
    };

    beforeAll(async () => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.JWT_SECRET ||= 'test-only-secret-for-testing-journeys';
        process.env.ENCRYPTION_KEY = key || 'ab'.repeat(32);
        const { PrismaClient } = require('@prisma/client');
        db = new PrismaClient();
        await installPaymentHistory(db);
        await require('../infra/lib/storeCatalogueRows').ensureStoreCatalogue(db);
        await db.businessProfile.updateMany({ where: { isTesting: true }, data: { isSuspended: true } });
        admin = await person('runner', { role: 'ADMIN' });
        ama = await person('ama');
        house = await openEveryDoor(db);
    }, 120000);
    afterAll(async () => {
        await db.businessProfile.updateMany({ where: { id: { in: made } }, data: { isSuspended: true } });
        await removePaymentHistory(db);
        await house?.close();
        await db.$disconnect();
        if (key === undefined) delete process.env.ENCRYPTION_KEY;
    }, 60000);

    describe('Eat', () => {
        beforeAll(() => open('EAT'), 60000);

        test('a dish to collect: accepted, cooked, paid, handed over with the code', async () => {
            const dish = await thing('Test jollof');
            const one = await order([{ productId: dish.id, quantity: 2 }]);
            await runs('POST', `/business-os/shop/orders/${one.id}/stage`, { stage: 'ACCEPTED' });
            const ticket = (await runs('GET', '/business-os/restaurant/kds')).board.allOrders.find((t) => t.businessOrderId === one.id);
            await cook(ticket.id);
            await pay('ORDER', one.id);
            const { pickupCode, stage } = (await buys('GET', `/me/shop-orders/${one.id}`)).order;
            expect(stage).toBe('READY');
            await runs('POST', `/business-os/shop/orders/${one.id}/handover`, { code: pickupCode });
            expect((await buys('GET', `/me/shop-orders/${one.id}`)).order).toMatchObject({ status: 'COMPLETED', stage: 'HANDED_OVER' });
        }, 60000);

        test('drinks go to the bar and desserts to their own station', async () => {
            const sections = await db.catalogSection.findMany({ where: { businessProfileId: biz.id }, select: { name: true, station: true } });
            expect(Object.fromEntries(sections.map((s) => [s.name, s.station]))).toEqual({ 'Test mains': null, 'Test drinks': 'BAR', 'Test desserts': 'DESSERT' });
        });

        test('a table: the code is scanned, dishes are ordered, cooked, served and paid', async () => {
            const [table] = (await runs('GET', '/business-os/restaurant/tables')).tables;
            const { token } = (await runs('GET', `/business-os/restaurant/tables/${table.id}/qr`)).qr;
            const tab = (await buys('POST', `/dine-in/tables/${token}/join`)).tab.id;
            await buys('POST', `/dine-in/tabs/${tab}/customer-items`, { productId: (await thing('Test burger')).id, quantity: 1 });
            const { confirmed } = await runs('POST', `/dine-in/floor/tabs/${tab}/confirm`);
            expect(confirmed).toHaveLength(1);
            await cook(confirmed[0]);
            await runs('POST', `/dine-in/floor/tabs/${tab}/served`);
            await buys('POST', `/dine-in/tabs/${tab}/request-bill`);
            await runs('POST', `/dine-in/tabs/${tab}/finalize`);
            expect((await pay('TABLE', tab)).received).toBe('45.00');
            expect((await buys('GET', `/dine-in/tabs/${tab}`)).tab.status).toBe('PAID');
        }, 60000);

        test('a table that pays in cash is written down as a test', async () => {
            const table = (await runs('GET', '/business-os/restaurant/tables')).tables.find((t) => t.label === 'Test table 2');
            const tab = (await runs('POST', '/dine-in/floor/tabs', { tableId: table.id, walkIn: true, partySize: 2 })).table.tabId;
            await runs('POST', `/dine-in/floor/tabs/${tab}/items`, { productId: (await thing('Test jollof')).id, quantity: 1 });
            expect((await runs('GET', `/dine-in/tabs/${tab}`)).tab.items).toHaveLength(1); // the counter page reads it
            const paid = await runs('POST', '/business-os/pos/cash-close-tab', { tabId: tab, cashReceived: '50.00', currency: 'GHS', idempotencyKey: `cash-${stamp}` });
            expect(paid).toMatchObject({ grandTotal: 40, change: 10 });
            const [entry] = await db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id, sourceType: 'DINE_IN_CASH' } });
            expect(entry.metadata).toMatchObject({ testing: true });
            // It can no longer be turned into a real business with these takings.
            await expect(require('../services/testingBusiness').setTestingMark(db, { bizId: biz.bizId, testing: false, actor: admin }))
                .rejects.toMatchObject({ code: 'BUSINESS_HAS_TEST_SALES' });
        }, 60000);

        test('a table is booked for the day after tomorrow and the party arrives', async () => {
            const { slots } = await buys('GET', `/dine-in/bookings/slots?bizId=${biz.bizId}&date=${day(2)}&partySize=2`);
            const { booking } = await buys('POST', '/dine-in/bookings', { bizId: biz.bizId, startsAt: slots.find((s) => s.available).startsAt, partySize: 2 });
            const { bookings } = await runs('GET', `/dine-in/bookings/business?date=${day(2)}`);
            expect(bookings.map((b) => b.id)).toEqual([booking.id]);
            await runs('POST', `/dine-in/bookings/business/${booking.id}/confirm`);
            expect((await runs('POST', `/dine-in/bookings/business/${booking.id}/arrive`)).booking.status).toBe('SEATED');
        }, 60000);
    });

    describe('Shop', () => {
        beforeAll(() => open('SHOP'), 60000);

        test('goods are counted: by size, nearly gone, and gone', async () => {
            expect(await thing('Test T-shirt')).toMatchObject({ stockQty: 12, sizeStock: { group: 'Size', left: { S: 4, M: 6, L: 2, XL: 0 } } });
            const low = await runs('GET', '/business-os/retail/low-stock');
            expect(JSON.stringify(low)).toContain('Test lamp');
        });

        test('a T-shirt in M: accepted, paid, ready, handed over', async () => {
            const shirt = await thing('Test T-shirt');
            const one = await order([{ productId: shirt.id, quantity: 1, variants: { Size: 'M' } }]);
            expect(await notices()).toContain('NEW_ORDER');
            await runs('POST', `/business-os/shop/orders/${one.id}/stage`, { stage: 'ACCEPTED' });
            await pay('ORDER', one.id);
            await runs('POST', `/business-os/shop/orders/${one.id}/stage`, { stage: 'READY' });
            const { pickupCode } = (await buys('GET', `/me/shop-orders/${one.id}`)).order;
            await runs('POST', `/business-os/shop/orders/${one.id}/handover`, { code: pickupCode });
            expect((await buys('GET', `/me/shop-orders/${one.id}`)).order.status).toBe('COMPLETED');
        }, 60000);

        test('what is sold out cannot be ordered, and an order the shop cancels says so', async () => {
            const shirt = await thing('Test T-shirt');
            await buys('POST', `/storefront/${biz.id}/checkout`, {
                currency: 'GHS', paymentMode: 'DIRECT', idempotencyKey: `xl-${stamp}`, items: [{ productId: shirt.id, quantity: 1, variants: { Size: 'XL' } }],
            }, [400, 409, 422]);
            const one = await order([{ productId: (await thing('Test lamp')).id, quantity: 1 }]);
            await runs('POST', `/business-os/shop/orders/${one.id}/cancel`, { reason: 'It broke' });
            expect((await buys('GET', `/me/shop-orders/${one.id}`)).order.cancelled).toMatchObject({ by: 'SHOP', reason: 'It broke' });
        }, 60000);
    });

    describe('Stay', () => {
        beforeAll(() => open('STAY'), 60000);

        test('a room: asked for, confirmed, paid, checked in, room service, the bill, checked out, cleaned', async () => {
            const quote = await buys('GET', `/marketplace/business/${biz.bizId}/stay-quote?checkIn=${day(0)}&checkOut=${day(2)}&guests=1`);
            expect(JSON.stringify(quote)).toContain('600.00');
            const room = await db.hotelRoom.findFirst({ where: { businessProfileId: biz.id, roomNumber: 'T101' } });
            const stay = (await buys('POST', `/marketplace/business/${biz.bizId}/reservations`, { roomId: room.id, checkInDate: day(0), checkOutDate: day(2) })).reservation.id;
            expect(await notices()).toContain('RESERVATION_NEW');
            await runs('PATCH', `/reservations/${stay}/confirm`);
            await pay('STAY', stay);
            await runs('POST', `/reservations/${stay}/checkin-by-id`, { azamanId: ama.azamanId });
            await buys('POST', `/reservations/${stay}/checkin/confirm`);
            await buys('POST', `/stays/${stay}/requests`, { kind: 'TOWELS', note: 'Two, please' });

            const bill = (await buys('GET', `/stays/${stay}/bill`)).data;
            expect(bill).toMatchObject({ enabled: true, status: 'OPEN' });
            await buys('POST', `/dine-in/tabs/${bill.tabId}/customer-items`, { productId: (await thing('Test club burger')).id, quantity: 1 });
            await runs('POST', `/business-os/hotel/stays/${stay}/charges`, { name: 'Laundry', priceGhs: '20.00' });
            const ticket = (await runs('GET', '/business-os/restaurant/kds')).board.allOrders.find((t) => t.dineInTabId === bill.tabId);
            expect(ticket.tableNumber).toBe('Room T101');

            // Nobody leaves with an open bill.
            expect((await runs('PATCH', `/reservations/${stay}/checkout`, {}, 409)).code).toBe('ROOM_BILL_OPEN');
            await runs('POST', `/business-os/hotel/stays/${stay}/finalize`);
            expect((await pay('TABLE', bill.tabId)).received).toBe('80.00');
            await runs('PATCH', `/reservations/${stay}/checkout`);
            const { pending } = (await runs('GET', '/business-os/hotel/housekeeping')).board;
            expect(pending.filter((t) => t.roomId === room.id).map((t) => t.taskType)).toContain('CHECKOUT_CLEAN');
        }, 60000);

        test('a room bill settled in cash at the desk', async () => {
            const room = await db.hotelRoom.findFirst({ where: { businessProfileId: biz.id, roomNumber: 'T102' } });
            const stay = (await buys('POST', `/marketplace/business/${biz.bizId}/reservations`, { roomId: room.id, checkInDate: day(0), checkOutDate: day(1) })).reservation.id;
            await runs('PATCH', `/reservations/${stay}/confirm`);
            await runs('POST', `/reservations/${stay}/checkin-by-id`, { azamanId: ama.azamanId });
            await runs('POST', `/business-os/hotel/stays/${stay}/charges`, { name: 'Laundry', priceGhs: '20.00' });
            await runs('POST', `/business-os/hotel/stays/${stay}/settle-cash`, { cashReceived: '1000.00', idempotencyKey: `desk-${stamp}` });
            await runs('PATCH', `/reservations/${stay}/checkout`);
            const [entry] = await db.businessLedgerEntry.findMany({ where: { businessProfileId: biz.id, sourceType: 'DINE_IN_CASH' } });
            expect(entry.metadata.testing).toBe(true);
        }, 60000);
    });

    describe('Ride', () => {
        beforeAll(() => open('RIDE'), 60000);

        test('two seats: found, reserved, paid, boarded by ID, on the road; a third is sold at the counter', async () => {
            const found = await buys('GET', `/marketplace/transit/search?from=${encodeURIComponent('Accra (test)')}&to=${encodeURIComponent('Kumasi (test)')}&date=${day(1)}`);
            expect(found.departures).toHaveLength(4);
            const back = await buys('GET', `/marketplace/transit/search?from=${encodeURIComponent('Kumasi (test)')}&to=${encodeURIComponent('Accra (test)')}&date=${day(1)}`);
            expect(back.departures).toHaveLength(4);
            const trip = found.departures[0].id;
            // Boarding opens an hour before: this one is about to leave.
            await db.transitTrip.update({ where: { id: trip }, data: { departureAt: new Date(Date.now() + 40 * 60 * 1000), arrivalAt: new Date(Date.now() + 130 * 60 * 1000) } });
            const seats = (await buys('POST', `/marketplace/transit/trips/${trip}/book`, { seatIds: ['1A', '1B'] })).booking.id;
            expect((await runs('GET', '/business-os/transit/reservations')).reservations.map((r) => r.id)).toContain(seats);
            await pay('SEAT', seats);
            const sold = await runs('POST', '/business-os/transit/counter/sales', { tripId: trip, seatIds: ['2A'], buyerName: 'Kofi', expectedTotalGhs: '120.00' });
            expect((await db.transitBooking.findUnique({ where: { id: sold.booking.id } })).metadata.testing).toBe(true);
            await runs('POST', `/transit/bookings/${seats}/board-by-id`, { azamanId: ama.azamanId });
            await buys('POST', `/transit/bookings/${seats}/boarding/confirm`);
            for (const status of ['BOARDING', 'DEPARTED']) await runs('POST', `/business-os/transit/trips/${trip}/status`, { status });
            expect((await buys('GET', '/transit/bookings')).bookings.find((b) => b.id === seats).status).toBe('IN_PROGRESS');
        }, 60000);

        test('a fare paid in cash, then the trip is cancelled and the operator owes it back', async () => {
            const trip = await db.transitTrip.findFirst({ where: { businessProfileId: biz.id, departureAt: { gt: new Date(Date.now() + 2 * DAY) } }, orderBy: { departureAt: 'asc' } });
            const { booking } = await buys('POST', `/marketplace/transit/trips/${trip.id}/book`, { seatIds: ['1A'] });
            expect(await runs('POST', `/business-os/transit/reservations/${booking.id}/confirm`, { paid: true, method: 'CASH' })).toMatchObject({ payment: 'PAID_DIRECT' });
            expect((await runs('POST', `/business-os/transit/trips/${trip.id}/cancel`, { reason: 'Test' })).message).toContain('120.00');
        }, 60000);

        test('there is a coach to book in a month too, and nothing is added twice', async () => {
            const count = () => db.transitTrip.count({ where: { businessProfileId: biz.id } });
            await keepTestingBusinessesReady(db);
            const before = await count();
            await keepTestingBusinessesReady(db);
            expect(await count()).toBe(before);
            const later = new Date(Date.now() + 30 * DAY);
            await keepTestingBusinessesReady(db, later);
            expect(await db.transitTrip.count({ where: { businessProfileId: biz.id, departureAt: { gt: later } } })).toBeGreaterThan(100);
        }, 60000);
    });

    describe('Fuel', () => {
        beforeAll(() => open('FUEL'), 60000);

        test('drivers near it read what there is and what it costs, and see a change', async () => {
            const near = async () => (await buys('GET', '/business/search/nearby?lat=5.6&lng=-0.18&category=FUEL')).locations.find((l) => l.businessProfileId === biz.id);
            const lines = (at) => at.fuel.map((l) => [l.grade, l.state, l.priceGhs]);
            expect(lines(await near())).toEqual([['PETROL', 'AVAILABLE', '15.00'], ['PREMIUM', 'AVAILABLE', '17.00'], ['DIESEL', 'AVAILABLE', '16.00'], ['LPG', 'FINISHED', '18.00']]);
            const [station] = (await runs('GET', '/business-os/fuel/stations')).stations;
            await runs('PUT', `/business-os/fuel/stations/${station.id}/grades/PETROL`, { isAvailable: false, priceGhs: '15.40' });
            expect(lines(await near())[0]).toEqual(['PETROL', 'FINISHED', '15.40']);
        }, 60000);

        test('the board does not grow old by itself, and a person\'s word is left to age', async () => {
            const at = new Date(Date.now() + 20 * 60 * 60 * 1000);
            await keepTestingBusinessesReady(db, at);
            const rows = await db.fuelBoardEntry.findMany({ where: { location: { businessProfileId: biz.id } } });
            expect(Object.fromEntries(rows.map((r) => [r.grade, r.saidAt.getTime() === at.getTime()]))).toEqual({ PETROL: false, PREMIUM: true, DIESEL: true, LPG: true });
        });

        test('oil from the station shop is ordered and paid', async () => {
            const one = await order([{ productId: (await thing('Test engine oil, 1 litre')).id, quantity: 1 }]);
            await pay('ORDER', one.id);
        }, 60000);
    });

    describe('from the administrator\'s own phone', () => {
        // The app's session: no administrator proof, and the business named as a workplace.
        const fromApp = async (who, method, path, { body, at = biz.id, expected = [200, 201] } = {}) => {
            const res = await house.knock(method, `/api${path}`, {
                token: jwt.sign({ id: who.id, role: 'USER', tokenVersion: 0 }, process.env.JWT_SECRET),
                headers: at ? { 'x-azaman-business': at } : {}, body: method === 'GET' ? undefined : body || {},
            });
            if (![].concat(expected).includes(res.status)) throw new Error(`${method} ${path} -> ${res.status} ${res.body.slice(0, 300)}`);
            return JSON.parse(res.body);
        };
        const jobs = async (who) => (await fromApp(who, 'GET', '/business-os/employees/my-workplaces', { at: null })).workplaces;

        beforeAll(() => keepTestingBusinessesReady(db), 60000);

        test('every testing business is a workplace to run, and nobody else\'s', async () => {
            const mine = await jobs(admin);
            expect(mine.map((w) => w.id)).toEqual(expect.arrayContaining(made));
            expect(mine.find((w) => w.id === biz.id)).toMatchObject({ isTesting: true, highestRole: true, roleLabel: 'Azaman team' });
            expect((await fromApp(admin, 'GET', '/business-os/employees/me')).employee.effectivePermissions).toEqual(['*']);
            await fromApp(admin, 'GET', '/business-os/ledger');
            expect(await jobs(ama)).toEqual([]);
            await fromApp(ama, 'GET', '/business-os/ledger', { expected: [403, 404] });
        }, 60000);

        test('a customer\'s message is read and answered there; the same person can still write as a customer', async () => {
            biz = await db.businessProfile.findFirstOrThrow({ where: { id: { in: made }, category: 'RETAIL' } });
            const item = await thing('Test mug');
            for (const who of [ama, admin]) await fromApp(who, 'POST', '/direct-messages/product-question', { at: null, body: { businessId: biz.id, productId: item.id, text: `Hello from ${who.id}` } });
            const inbox = async () => (await fromApp(admin, 'GET', `/direct-messages/business-inbox?businessId=${biz.id}`)).conversations;
            expect((await inbox()).map((c) => [c.user.id, c.lastMessagePreview]).sort()).toEqual([ama, admin].map(({ id }) => [id, `About Test mug: Hello from ${id}`]).sort());
            await fromApp(admin, 'POST', '/direct-messages/send', { body: { businessId: biz.id, userId: ama.id, text: 'Yes, we are open' } });
            const thread = (await fromApp(ama, 'GET', `/direct-messages/my-thread?businessId=${biz.id}`, { at: null })).messages;
            expect(thread.map((m) => m.text)).toEqual([`About Test mug: Hello from ${ama.id}`, 'Yes, we are open']);
        }, 60000);

        test('a row somebody ended stays ended, and whoever is no longer an administrator leaves the team', async () => {
            const row = (userId) => db.businessEmployee.findUnique({ where: { businessProfileId_userId: { businessProfileId: biz.id, userId } } });
            await db.businessEmployee.update({ where: { id: (await row(admin.id)).id }, data: { status: 'SUSPENDED' } });
            const helper = await person('helper', { role: 'ADMIN' });
            await keepTestingBusinessesReady(db);
            expect((await row(admin.id)).status).toBe('SUSPENDED');
            expect((await row(helper.id)).status).toBe('ACTIVE');
            await db.user.update({ where: { id: helper.id }, data: { role: 'USER' } });
            await keepTestingBusinessesReady(db);
            expect((await row(helper.id)).status).toBe('TERMINATED');
            expect(await jobs(helper)).toEqual([]);
            await db.businessEmployee.updateMany({ where: { businessProfileId: biz.id, userId: admin.id }, data: { status: 'ACTIVE' } });
            await db.user.delete({ where: { id: helper.id } });
        }, 60000);
    });
});
