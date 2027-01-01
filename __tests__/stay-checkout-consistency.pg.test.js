'use strict';

// Two real database clients. Place the second action at a precise boundary
// of the first one, without sleeps or assumptions about which query wins.
jest.mock('../services/ownerActivity', () => ({ activity: jest.fn(async () => {}) }));
const { PrismaClient } = require('@prisma/client');
const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
const { checkOutReservation } = require('../services/reservationLifecycleService');
const folio = require('../services/stayFolioService');
const requests = require('../services/stayRequestService');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;
const day = 86400000;
const overlay = (source, methods) => new Proxy({}, {
    get: (_target, key) => Object.hasOwn(methods, key) ? methods[key] : source[key],
});

run('Stay room moves, first folio and checkout share a reservation', () => {
    let db, other, hotel, guest, source, target, stay, ids;
    const users = [];
    const hotelIds = [];
    let sequence = 0;
    beforeAll(() => {
        db = new PrismaClient({ datasourceUrl: url });
        other = new PrismaClient({ datasourceUrl: url });
    });
    beforeEach(async () => {
        const stamp = Date.now() + '-' + (++sequence);
        const person = async prefix => {
            const username = prefix + stamp;
            const row = await db.user.create({ data: { username, email: username + '@example.test', password: 'x' } });
            users.push(row.id);
            return row;
        };
        const owner = await person('desk');
        guest = await person('guest');
        hotel = await db.businessProfile.create({ data: {
            userId: owner.id, bizId: 'BIZ-ST-' + stamp, businessName: 'Desk ' + stamp,
            category: 'HOSPITALITY', isTesting: true,
        } });
        hotelIds.push(hotel.id);
        const room = roomNumber => db.hotelRoom.create({ data: {
            businessProfileId: hotel.id, roomNumber, roomType: 'STANDARD', status: 'AVAILABLE',
            capacity: 2, basePriceUsdc: 0, basePriceGhs: '150.00',
        } });
        source = await room('202');
        target = await room('305');
        const today = Math.floor(Date.now() / day) * day;
        stay = await db.reservation.create({ data: {
            reservationRef: 'CO-' + stamp, businessProfileId: hotel.id, customerId: guest.id,
            serviceItemId: source.id, status: 'CHECKED_IN', checkedInAt: new Date(),
            startDatetime: new Date(today), endDatetime: new Date(today + 2 * day),
            amountUsdc: 0, currency: 'GHS', amountGhs: '300.00',
        } });
        ids = { businessProfileId: hotel.id, reservationId: stay.id };
        await db.hotelRoom.update({ where: { id: source.id }, data: { status: 'OCCUPIED', currentReservationId: stay.id } });
    });
    afterAll(async () => {
        try {
            const where = { businessProfileId: { in: hotelIds } };
            await db.businessLedgerEntry.deleteMany({ where });
            await db.dineInTab.deleteMany({ where });
            await db.hotelHousekeepingTask.deleteMany({ where });
            await db.reservation.deleteMany({ where });
            await db.hotelRoom.deleteMany({ where });
            await db.businessProfile.deleteMany({ where: { id: { in: hotelIds } } });
            await db.user.deleteMany({ where: { id: { in: users } } });
        } finally {
            await Promise.all([db.$disconnect(), other.$disconnect()]);
        }
    }, 20000);

    const move = (client, extra = {}) => new HotelOpsService(client).moveRoom(stay.id, {
        newRoomId: target.id, reason: 'Noise', ...extra,
    }, hotel.id);
    const bill = client => folio.getGuestBill(client, { reservationId: stay.id, userId: guest.id });
    const roomNow = row => db.hotelRoom.findUnique({ where: { id: row.id } });
    const beforeOpen = action => overlay(db, {
        $transaction: async (work, options) => {
            await action();
            return db.$transaction(work, options);
        },
    });

    test('a checked-out guest cannot occupy a second room even when the old desk sent no preconditions', async () => {
        const delayed = overlay(db, {
            $transaction: work => db.$transaction(tx => work(overlay(tx, {
                reservation: overlay(tx.reservation, {
                    updateMany: async args => {
                        await checkOutReservation(other, ids);
                        return tx.reservation.updateMany(args);
                    },
                }),
            }))),
        });
        await expect(move(delayed)).rejects.toMatchObject({ code: 'BOOKING_CHANGED', statusCode: 409 });
        expect(await db.reservation.findUnique({ where: { id: stay.id } }))
            .toMatchObject({ serviceItemId: source.id, status: 'CHECKED_OUT' });
        expect(await roomNow(source)).toMatchObject({ status: 'CLEANING', currentReservationId: null });
        expect(await roomNow(target)).toMatchObject({ status: 'AVAILABLE', currentReservationId: null });
        expect(await db.hotelHousekeepingTask.count({ where: ids })).toBe(1);
    });

    test('the desk must still be looking at the same room and stay state', async () => {
        for (const input of [
            { expectedRoomId: null }, { expectedRoomId: 5 }, { expectedRoomId: ' ' },
            { expectedRoomId: ' ' + source.id }, { expectedStatus: [] }, { expectedStatus: 'CHECKED_OUT' },
        ]) {
            await expect(move(db, input)).rejects.toMatchObject({ code: 'INVALID_INPUT', statusCode: 400 });
        }
        for (const input of [{ expectedRoomId: target.id }, { expectedStatus: 'CONFIRMED' }]) {
            await expect(move(db, input)).rejects.toMatchObject({ code: 'BOOKING_CHANGED', statusCode: 409 });
        }
        const review = { expectedRoomId: source.id, expectedStatus: 'CHECKED_IN' };
        expect(await move(db, review)).toMatchObject({
            ok: true, reservation: { id: stay.id, serviceItemId: target.id, status: 'CHECKED_IN' },
        });
        await expect(move(other, review)).rejects.toMatchObject({ code: 'BOOKING_CHANGED' });
        expect(await checkOutReservation(other, ids)).toMatchObject({ status: 'CHECKED_OUT', serviceItemId: target.id });
        expect(await roomNow(target)).toMatchObject({ status: 'CLEANING', currentReservationId: null });
    });

    const beforeRequestLock = action => overlay(db, {
        $transaction: work => db.$transaction(tx => work(overlay(tx, {
            $executeRaw: async (...args) => {
                await action();
                return tx.$executeRaw(...args);
            },
        }))),
    });

    test.each([
        ['checkout', () => checkOutReservation(other, ids), 'STAY_NOT_CHECKED_IN'],
        ['room move', () => move(other), 'STAY_CHANGED'],
        ['new guest', () => other.reservation.update({
            where: { id: stay.id }, data: { customerId: null, guestName: 'Walk-in guest' },
        }), 'RESERVATION_NOT_FOUND'],
    ])('a guest repair waiting behind a %s cannot reach housekeeping', async (_, action, code) => {
        const emit = jest.fn();
        const io = { to: () => ({ emit }) };
        await expect(requests.createRequest(beforeRequestLock(action), {
            reservationId: stay.id, userId: guest.id, kind: 'MAINTENANCE', note: 'Tap drips', io,
        })).rejects.toMatchObject({ code });
        expect(emit).not.toHaveBeenCalled();
        expect(await db.hotelHousekeepingTask.count({ where: { ...ids, taskType: 'MAINTENANCE' } })).toBe(0);
    });

    test('guest repairs stay separate from staff reports and a repeated note creates one task', async () => {
        const current = { reservationId: stay.id, userId: guest.id };
        const internal = await db.hotelHousekeepingTask.create({
            data: { ...ids, roomId: source.id, taskType: 'MAINTENANCE', description: 'Something needs fixing in the bathroom' },
        });
        expect(await requests.listRequests(db, current)).toEqual([]);
        const emit = jest.fn();
        const io = { to: () => ({ emit }) };
        const first = await requests.createRequest(db, { ...current, kind: 'MAINTENANCE', io });
        expect(first.duplicate).toBe(false);
        expect(first.request.id).not.toBe(internal.id);
        expect(first.request.note).toBeNull();
        expect(requests.guestAskedFor(internal)).toBeNull();
        const saved = await db.hotelHousekeepingTask.findUnique({ where: { id: first.request.id } });
        expect(requests.guestAskedFor(saved)).toBe('Something needs fixing');
        const ask = (client, note) => requests.createRequest(client, { ...current, kind: 'MAINTENANCE', note, io });
        const [one, two] = await Promise.all([ask(db, 'Tap  drips'), ask(other, 'Tap drips')]);
        expect(one.request.id).toEqual(two.request.id);
        expect(one.duplicate).not.toBe(two.duplicate);
        expect(emit.mock.calls).toEqual([
            ['hotel:guest_request', { refresh: true }],
            ['hotel:guest_request', { refresh: true }],
        ]);
        expect((await requests.listRequests(db, current)).map(row => row.id).sort())
            .toEqual([first.request.id, one.request.id].sort());
    });

    test('a guest opening the first bill after a racing checkout sees no payable folio', async () => {
        const result = await bill(beforeOpen(() => checkOutReservation(other, ids)));
        expect(result).toMatchObject({
            status: 'NONE', tabId: null, reservationStatus: 'CHECKED_OUT', viewer: { canOrder: false, canPay: false },
        });
        expect(await db.dineInTab.count({ where: ids })).toBe(0);
    });

    test('an earlier guest cannot open a bill after the registered guest changes', async () => {
        const reassigned = beforeOpen(() => other.reservation.update({
            where: { id: stay.id }, data: { customerId: null, guestName: 'Walk-in guest' },
        }));
        await expect(bill(reassigned)).rejects.toMatchObject({ code: 'RESERVATION_NOT_FOUND', statusCode: 404 });
        expect(await db.dineInTab.count({ where: ids })).toBe(0);
    });

    test('a guest opening the first bill follows a completed move and payment still holds checkout', async () => {
        const result = await bill(beforeOpen(() => move(other)));
        expect(result).toMatchObject({ room: { id: target.id }, label: 'Room 305', status: 'OPEN' });
        expect(result.items).toMatchObject([{ name: 'Room 305 · 2 nights', lineTotalGhs: '300.00' }]);
        await expect(checkOutReservation(other, ids)).rejects.toMatchObject({ code: 'ROOM_BILL_OPEN' });
        expect(await roomNow(target)).toMatchObject({ currentReservationId: stay.id, status: 'OCCUPIED' });
    });

    test('two first reads create one tab and one charge for the same nights', async () => {
        const [a, b] = await Promise.all([bill(db), bill(other)]);
        expect(a.tabId).toEqual(expect.any(String));
        expect(b.tabId).toBe(a.tabId);
        expect(await db.dineInTabItem.count({ where: { dineInTabId: a.tabId } })).toBe(1);
    });

    test('two desks retrying the same reviewed cash record return a single durable close', async () => {
        const before = await bill(db);
        const review = {
            ...ids, actorId: hotel.userId, idempotencyKey: 'checkout-' + stay.id, cashReceived: '500.00',
            expectedRoomId: source.id, expectedTabId: before.tabId,
            expectedItemIds: before.items.map(item => item.id), expectedTotalGhs: before.totals.totalGhs,
        };
        const answers = await Promise.all([db, other].map(client => folio.settleRoomBillCash(client, review)));
        expect(answers.filter(a => a.result.duplicate)).toHaveLength(1);
        expect(answers.map(a => String(a.result.grandTotal))).toEqual(['300', '300']);
        expect(await db.businessLedgerEntry.count({
            where: { businessProfileId: hotel.id, sourceType: 'DINE_IN_CASH', sourceId: before.tabId },
        })).toBe(1);
    });

    test.each(['another charge', 'an equal-price replacement'])(
        'reviewed cash rejects %s committed while the desk waits for the stay lock',
        async change => {
            const desk = { ...ids, actorId: hotel.userId };
            const added = await folio.postCharge(db, { ...desk, name: 'Laundry', priceGhs: '30.00' });
            const before = await bill(db);
            const review = {
                ...desk, idempotencyKey: 'checkout-' + stay.id, cashReceived: '500.00',
                expectedRoomId: source.id, expectedTabId: before.tabId,
                expectedItemIds: before.items.map(item => item.id), expectedTotalGhs: before.totals.totalGhs,
            };
            let changed = false;
            // The first raw query takes the stay lock. Only delay that query
            // once, so a database retry must observe the committed edit.
            const delayed = overlay(db, {
                $transaction: (work, options) => db.$transaction(tx => work(overlay(tx, {
                    $queryRaw: async (...args) => {
                        if (!changed && String(args[0]).includes('FROM "Reservation"')) {
                            changed = true;
                            if (change === 'another charge') {
                                await folio.postCharge(other, { ...desk, name: 'Breakfast', priceGhs: '12.00' });
                            } else {
                                await other.$transaction(async writer => {
                                    await writer.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${stay.id} FOR UPDATE`;
                                    await writer.$queryRaw`SELECT id FROM "DineInTab" WHERE id = ${before.tabId} FOR UPDATE`;
                                    await writer.dineInTabItem.update({
                                        where: { id: added.item.id }, data: { id: 'replacement-' + stay.id, name: 'Pressing' },
                                    });
                                });
                            }
                        }
                        return tx.$queryRaw(...args);
                    },
                })), options),
            });
            await expect(folio.settleRoomBillCash(delayed, review)).rejects.toMatchObject({ code: 'BILL_CHANGED' });
            expect(changed).toBe(true);
            const after = await bill(other);
            expect(after.status).toBe('OPEN');
            expect(after.items.map(item => item.id)).not.toEqual(review.expectedItemIds);
            if (change === 'an equal-price replacement') expect(after.totals.totalGhs).toBe(review.expectedTotalGhs);
            expect(await other.businessLedgerEntry.count({
                where: { businessProfileId: hotel.id, sourceType: 'DINE_IN_CASH', sourceId: before.tabId },
            })).toBe(0);
        },
    );
});
