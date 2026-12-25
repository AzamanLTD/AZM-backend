'use strict';

/**
 * ONE ROOM, A DAY AND A NIGHT (real PostgreSQL): the database's guard, which
 * decides under a race.
 *
 *   T1. The database and the server say the same about every pair of stays:
 *       azm_stays_clash and hotelRoomAvailability.staysClash, for many hours,
 *       lengths and hotel times, and for times that were never said or are
 *       not times.
 *   T2. A booking written straight to the table obeys the rule: a day that
 *       ends at check-in time and a night that begins there both stand; a
 *       minute more does not. A day stay stays within one day.
 *   T3. Two requests at once: day and day, one wins; day and that same night
 *       touching at check-in time, both win.
 *   T4. A night becoming a day (or the reverse) on the row is checked again.
 *   T5. Closures count for a day stay, and a day stay stops a closure.
 *   T5b. A day guest in the room holds it for their own hours only; a night
 *       guest who is still there holds it for tonight.
 *   T6. Installing again: a day beside a night stands even when the hotel has
 *       changed its times since; a day inside somebody's stay is reported.
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { Prisma } = require('@prisma/client');
const { createWorld, day } = require('./helpers/stayHotel');
const { staysClash } = require('../services/hotelRoomAvailability');
const { hotelTimes } = require('../services/reservationView');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const D = 86400000;

run('one room, a day and a night (real PostgreSQL)', () => {
    jest.setTimeout(120000);
    let w;
    beforeAll(() => { w = createWorld(); });
    afterAll(() => w.close());

    const at = (n, time) => new Date(`${day(n)}T${time}:00.000Z`);
    const times = { checkInTime: '17:00', checkOutTime: '09:00' };
    const hotel = (more = {}) => w.hotel({ businessMeta: times, dayStayOn: true, dayStayFrom: '09:00', dayStayUntil: '17:00', ...more });
    const forDay = (n, from = '09:00', until = '17:00') => ({ dayStay: true, startDatetime: at(n, from), endDatetime: at(n, until) });
    const taken = (promise) => promise.then(() => false, (err) => {
        expect(String(err.message)).toMatch(/already claimed|reservation_capacity_claim|Unique constraint|capacity/i);
        return true;
    });

    test('T1: the database and the server agree on every pair', async () => {
        const base = Date.UTC(2027, 0, 10);
        const stays = [];
        for (const n of [0, 1, 2]) {
            for (const length of [1, 2]) stays.push({ dayStay: false, startDatetime: new Date(base + n * D), endDatetime: new Date(base + (n + length) * D) });
            for (const [from, until] of [['00:00', '09:00'], ['09:00', '17:00'], ['08:59', '17:01'], ['17:00', '23:59']]) {
                const on = (time) => new Date(`${new Date(base + n * D).toISOString().slice(0, 10)}T${time}:00.000Z`);
                stays.push({ dayStay: true, startDatetime: on(from), endDatetime: on(until) });
            }
        }
        const metas = [
            null, {}, times, { checkInTime: '14:00' }, { checkOutTime: '12:00' }, { checkInTime: '00:00', checkOutTime: '23:59' },
            { checkInTime: ' 17:00 ', checkOutTime: '9:00' }, { checkInTime: '25:00', checkOutTime: 'noon' }, { checkInTime: 14, checkOutTime: null },
        ];
        let clashes = 0;
        for (const meta of metas) {
            const json = JSON.stringify(meta);
            const pairs = stays.flatMap((a) => stays.map((b) => [a, b]));
            const rows = await w.db.$queryRaw(Prisma.sql`
                SELECT azm_stays_clash(p.a1, p.a2, p.ad, p.b1, p.b2, p.bd,
                         azm_hotel_clock(${json}::jsonb, 'checkInTime'), azm_hotel_clock(${json}::jsonb, 'checkOutTime')) AS clash
                FROM jsonb_to_recordset(${JSON.stringify(pairs.map(([a, b], n) => ({
        n, a1: a.startDatetime, a2: a.endDatetime, ad: a.dayStay, b1: b.startDatetime, b2: b.endDatetime, bd: b.dayStay,
    })))}::jsonb) AS p(n int, a1 timestamp, a2 timestamp, ad boolean, b1 timestamp, b2 timestamp, bd boolean) ORDER BY p.n`);
            const here = pairs.map(([a, b]) => staysClash(a, b, hotelTimes({ businessMeta: meta })));
            expect(rows.map((r) => r.clash)).toEqual(here);
            clashes += here.filter(Boolean).length;
        }
        expect(clashes).toBeGreaterThan(500);
    });

    test('T2: a direct write obeys the rule, to the minute', async () => {
        const h = await hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        await h.booking(guest, room, 10, 11);
        // The day before the night, touching at check-in; the day after it, touching at check-out.
        await h.booking(guest, room, 10, 11, forDay(10));
        await h.booking(guest, room, 11, 12, forDay(11));
        expect(await taken(h.booking(guest, room, 10, 11, forDay(10)))).toBe(true);
        const other = await h.room('102');
        await h.booking(guest, other, 10, 12);
        for (const hours of [forDay(10, '09:00', '17:01'), forDay(11), forDay(12, '08:59', '10:00')]) {
            expect(await taken(h.booking(guest, other, 10, 11, hours))).toBe(true);
        }
        // The other way round: the day is there first.
        const third = await h.room('103');
        await h.booking(guest, third, 10, 11, forDay(10));
        expect(await taken(h.booking(guest, third, 9, 11))).toBe(true);
        await h.booking(guest, third, 10, 12);
        await h.booking(guest, third, 9, 10);
        // Within one day, and never backwards.
        const fourth = await h.room('104');
        await expect(h.booking(guest, fourth, 10, 11, { dayStay: true, startDatetime: at(10, '09:00'), endDatetime: at(11, '09:00') })).rejects.toThrow(/Invalid reservation interval|reservation_interval_valid/);
        await expect(h.booking(guest, fourth, 10, 11, forDay(10, '17:00', '09:00'))).rejects.toThrow(/Invalid reservation interval|reservation_interval_valid/);
    });

    test('T2b: a hotel that never said its times: the night starts at midnight', async () => {
        const h = await hotel({ businessMeta: undefined });
        const room = await h.room('101');
        const guest = await w.person('ama');
        await h.booking(guest, room, 10, 11);
        expect(await taken(h.booking(guest, room, 10, 11, forDay(10)))).toBe(true);
        await h.booking(guest, room, 11, 12, forDay(11));
    });

    test('T3: at the same moment, one day guest wins; a day and that night both do', async () => {
        const h = await hotel();
        const [ama, kofi] = [await w.person('ama'), await w.person('kofi')];
        const one = await h.room('101');
        const both = await Promise.all([taken(h.booking(ama, one, 10, 11, forDay(10))), taken(h.booking(kofi, one, 10, 11, forDay(10)))]);
        expect(both.sort()).toEqual([false, true]);
        const two = await h.room('102');
        expect(await Promise.all([taken(h.booking(ama, two, 10, 11, forDay(10))), taken(h.booking(kofi, two, 10, 11))])).toEqual([false, false]);
        const three = await h.room('103');
        const overlap = await Promise.all([taken(h.booking(ama, three, 10, 11, forDay(10, '09:00', '17:01'))), taken(h.booking(kofi, three, 10, 11))]);
        expect(overlap.sort()).toEqual([false, true]);
        expect(await w.db.reservation.count({ where: { businessProfileId: h.profile.id } })).toBe(4);
    });

    test('T4: changing the kind of a booked stay is checked like a new one', async () => {
        const h = await hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        await h.booking(guest, room, 10, 11);
        const visit = await h.booking(guest, room, 10, 11, forDay(10));
        expect(await taken(w.db.reservation.update({ where: { id: visit.id }, data: { dayStay: false } }))).toBe(true);
        expect((await w.db.reservation.findUnique({ where: { id: visit.id } })).dayStay).toBe(true);
    });

    test('T5b: tonight can be booked while a day guest is in the room, not while a night guest is', async () => {
        // The latest hours there are: the database reads the real time of day.
        const h = await hotel({ businessMeta: { checkInTime: '23:59', checkOutTime: '09:00' } });
        const guest = await w.person('ama');
        for (const [number, stay, held] of [
            ['101', { dayStay: true, startDatetime: at(0, '00:01'), endDatetime: at(0, '23:59') }, false],
            // Their hours are over and they have not left.
            ['102', { dayStay: true, startDatetime: at(0, '00:00'), endDatetime: new Date(new Date(day(0)).getTime() + 1) }, true],
            ['103', { startDatetime: new Date(day(-1)), endDatetime: new Date(day(0)) }, true],
        ]) {
            const room = await h.room(number);
            const inside = await h.booking(guest, room, 0, 1, { status: 'CHECKED_IN', checkedInAt: new Date(), ...stay });
            await w.db.hotelRoom.update({ where: { id: room.id }, data: { status: 'OCCUPIED', currentReservationId: inside.id } });
            const night = h.booking(guest, room, 0, 1).then(() => false, (err) => {
                expect(String(err.message)).toMatch(/occupied|room_unavailable|Unique constraint/i);
                return true;
            });
            expect([number, await night]).toEqual([number, held]);
        }
    });

    test('T5: a closed day is closed for a day stay, and a day stay stops a closure', async () => {
        const h = await hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        const close = (from, to) => w.db.hotelRoomBlock.create({ data: { roomId: room.id, startDate: new Date(day(from)), endDate: new Date(day(to)), reason: 'Painting' } });
        await close(10, 11);
        await expect(h.booking(guest, room, 10, 11, forDay(10))).rejects.toThrow(/blocked|Unique constraint/i);
        await h.booking(guest, room, 11, 12, forDay(11));
        await expect(close(11, 12)).rejects.toThrow(/conflicts with a booking|Unique constraint/i);
        await close(12, 13);
    });

    test('T6: installing again reports only what clashes whatever the hours', async () => {
        const install = () => {
            try {
                execFileSync(process.execPath, [path.join(__dirname, '../infra/install-reservation-capacity-overlay.js')], { env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL }, stdio: 'pipe' });
                return 'installed';
            } catch (err) { return String(err.stderr); }
        };
        const h = await hotel();
        const room = await h.room('101');
        const guest = await w.person('ama');
        await h.booking(guest, room, 10, 11);
        const visit = await h.booking(guest, room, 10, 11, forDay(10));
        // The hotel's nights now begin at noon: both stays were promised and stand.
        await w.db.businessProfile.update({ where: { id: h.profile.id }, data: { businessMeta: { checkInTime: '12:00', checkOutTime: '09:00' } } });
        expect(install()).toBe('installed');
        // A day in the middle of a stay can only be there without the guard.
        await w.db.$executeRawUnsafe('ALTER TABLE "Reservation" DISABLE TRIGGER azm_reservation_capacity_trigger');
        try {
            await w.db.reservation.update({ where: { id: visit.id }, data: { startDatetime: at(21, '09:00'), endDatetime: at(21, '17:00') } });
            await h.booking(guest, room, 20, 23);
        } finally {
            await w.db.$executeRawUnsafe('ALTER TABLE "Reservation" ENABLE TRIGGER azm_reservation_capacity_trigger');
        }
        expect(install()).toContain('Existing overlapping active reservations');
        await w.db.reservation.update({ where: { id: visit.id }, data: { status: 'CANCELLED_BUSINESS' } });
        expect(install()).toBe('installed');
    });
});
