'use strict';

const { randomUUID } = require('node:crypto');
const { rideWorld } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('manual station meter readings (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let one; let two;

    const station = label => w.db.businessLocation.create({
        data: { businessProfileId: biz.id, label, address: 'Accra', latitude: 5.6, longitude: -0.1 },
    });
    const board = (at = one, grade = 'PETROL') => `/fuel/stations/${at.id}/grades/${grade}`;
    const readings = (at, grade) => `${board(at, grade)}/readings`;
    const begin = (opening = '100.125', meter = 'pump 2-A') => ({ requestId: randomUUID(), meter, opening });
    const finish = (reading, closing = '101.750') => ({
        requestId: randomUUID(), expectedOpening: reading.opening, closing,
    });
    const open = (body, at, grade, by = owner) => w.post(by, readings(at, grade), body);
    const close = (reading, body, at, grade, by = owner) =>
        w.post(by, `${readings(at, grade)}/${reading.id}/close`, body);
    const saved = response => {
        expect(response.status).toBe(200);
        expect(response.body.success).toBe(true);
        expect(response.body.reading.id).toEqual(expect.any(String));
        return response.body.reading;
    };
    const history = async (at, grade, by = owner) => {
        const result = await w.get(by, readings(at, grade));
        expect(result.status).toBe(200);
        expect(result.body.success).toBe(true);
        return result.body.readings;
    };
    const boardRows = () => w.db.fuelBoardEntry.findMany({ where: { locationId: one.id } });

    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        ({ owner, biz } = await w.company('Volta Fuel'));
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { category: 'FUEL' } });
        one = await station('Spintex');
        two = await station('Tema');
        expect((await w.put(owner, board(), { isAvailable: true, priceGhs: '15.5' })).status).toBe(200);
    });

    test('opening fixes the price and closing measures the exact difference without changing the board', async () => {
        expect(await history()).toEqual([]);
        const before = await boardRows();
        const reading = saved(await open(begin('123456789.2', 'pump 1-A_2.3')));
        expect(reading).toMatchObject({
            meter: 'PUMP 1-A_2.3', grade: 'PETROL', opening: '123456789.200', priceGhs: '15.50',
            closing: null, closedAt: null, dispensed: null,
        });
        expect(new Date(reading.openedAt).toISOString()).toBe(reading.openedAt);
        expect(await boardRows()).toEqual(before);
        expect((await w.put(owner, board(), { isAvailable: false, priceGhs: '17.95' })).status).toBe(200);
        const changed = await boardRows();
        const result = saved(await close(reading, finish(reading, '123456790.001')));
        expect(result).toMatchObject({
            ...reading, closing: '123456790.001', dispensed: '0.801', closedAt: expect.any(String),
        });
        expect(new Date(result.closedAt).toISOString()).toBe(result.closedAt);
        expect(Date.parse(result.closedAt)).toBeGreaterThanOrEqual(Date.parse(reading.openedAt));
        expect(await history()).toEqual([result]);
        expect(await boardRows()).toEqual(changed);
    });

    test('an existing reading can close after the station stops selling this grade', async () => {
        expect((await open(begin(), two)).status).toBe(409);
        expect((await w.put(owner, board(two), { isAvailable: true })).status).toBe(200);
        const reading = saved(await open(begin('0'), two));
        expect(reading).toMatchObject({ priceGhs: null, opening: '0.000' });
        expect((await w.delete(owner, board(two))).status).toBe(200);
        const result = saved(await close(reading, finish(reading, '0.000'), two));
        expect(result).toMatchObject({ closing: '0.000', dispensed: '0.000', priceGhs: null });
        expect(await history(two)).toEqual([result]);
        expect((await open(begin(), two)).status).toBe(409);
        expect(await w.db.fuelBoardEntry.count({ where: { locationId: two.id } })).toBe(0);
    });

    test('competing openings and closings each produce one winner for the same meter', async () => {
        const openings = await Promise.all([open(begin('5', 'a1')), open(begin('6', 'A1'))]);
        expect(openings.map(r => r.status).sort()).toEqual([200, 409]);
        const reading = saved(openings.find(r => r.status === 200));
        expect(await history()).toEqual([reading]);
        const closings = await Promise.all([
            close(reading, finish(reading, '12')), close(reading, finish(reading, '13')),
        ]);
        expect(closings.map(r => r.status).sort()).toEqual([200, 409]);
        const winner = saved(closings.find(r => r.status === 200));
        expect(['12.000', '13.000']).toContain(winner.closing);
        expect(await history()).toEqual([winner]);
    });

    test('identical simultaneous retries return one record and a key cannot be reused for another value', async () => {
        const start = begin();
        const [first, again] = (await Promise.all([open(start), open(start)])).map(saved);
        expect(again).toEqual(first);
        expect((await open({ ...start, meter: 'B' })).status).toBe(409);
        expect((await open({ ...start, opening: '102' })).status).toBe(409);
        const end = finish(first);
        expect((await close(first, { ...end, expectedOpening: '100.124' })).status).toBe(409);
        expect(await history()).toEqual([first]);
        const [result, retry] = (await Promise.all([close(first, end), close(first, end)])).map(saved);
        expect(retry).toEqual(result);
        expect(saved(await close(first, end))).toEqual(result);
        expect((await close(first, { ...end, closing: '104' })).status).toBe(409);
        expect(await history()).toEqual([result]);
    });

    test('a meter may start at the previous close or higher, and another meter has its own sequence', async () => {
        const first = saved(await open(begin()));
        const end = saved(await close(first, finish(first)));
        expect((await open(begin('101.749', 'PUMP 2-A'))).status).toBe(409);
        const next = saved(await open(begin(end.closing)));
        expect(next.id).not.toBe(first.id);
        saved(await close(next, finish(next, '101.751')));
        const later = saved(await open(begin('999999999.999')));
        expect(later.opening).toBe('999999999.999');
        expect(saved(await open(begin('0', 'B'))).opening).toBe('0.000');
    });

    test('invalid request IDs, meter names and decimal inputs cannot change a reading', async () => {
        const invalid = ['-1', '0.0001', '1e3', '1000000000', '', null, {}];
        for (const opening of invalid) expect((await open(begin(opening))).status).toBe(400);
        for (const meter of [' ', 'a'.repeat(25), 'meter/1', 'mèter']) {
            expect((await open(begin('0', meter))).status).toBe(400);
        }
        expect((await open({ ...begin(), requestId: 'bad' })).status).toBe(400);
        expect(await history()).toEqual([]);
        const reading = saved(await open(begin('100', 'a'.repeat(24))));
        for (const closing of invalid) expect((await close(reading, finish(reading, closing))).status).toBe(400);
        expect((await close(reading, { ...finish(reading), requestId: null })).status).toBe(400);
        expect((await close(reading, { ...finish(reading), expectedOpening: '100.0001' })).status).toBe(400);
        expect((await close(reading, finish(reading, '99.999'))).status).toBe(400);
        expect(await history()).toEqual([reading]);
    });

    test('the station and grade scope every read and close, even when the meter names match', async () => {
        expect((await w.put(owner, board(two), { isAvailable: true })).status).toBe(200);
        expect((await w.put(owner, board(one, 'DIESEL'), { isAvailable: true })).status).toBe(200);
        const reading = saved(await open(begin()));
        for (const [at, grade] of [[one, 'DIESEL'], [two, 'PETROL']]) {
            expect(await history(at, grade)).toEqual([]);
            expect((await close(reading, finish(reading), at, grade)).status).toBe(404);
            const own = saved(await open(begin(), at, grade));
            expect(await history(at, grade)).toEqual([own]);
        }
        expect((await open(begin(), one, 'WATER')).status).toBe(400);
        expect(await history()).toEqual([reading]);
    });

    test('foreign staff, workers without the grant and workers at another station cannot read or write', async () => {
        const other = await w.company('Other Fuel');
        await w.db.businessProfile.update({ where: { id: other.biz.id }, data: { category: 'FUEL' } });
        const worker = await w.staff(biz, []);
        const role = await w.db.businessRole.create({
            data: { businessProfileId: biz.id, key: 'pump', label: 'Pump', permissions: ['fuel.board.manage'] },
        });
        await w.db.employeeRoleAssignment.create({
            data: { employeeId: worker.employee.id, businessProfileId: biz.id, roleId: role.id, locationId: two.id },
        });
        const reading = saved(await open(begin()));
        for (const by of [other.owner, await w.staff(biz, ['orders.view']), worker]) {
            expect((await w.get(by, readings())).status).toBe(403);
            expect((await open(begin('0', 'B'), one, 'PETROL', by)).status).toBe(403);
            expect((await close(reading, finish(reading), one, 'PETROL', by)).status).toBe(403);
        }
        expect(await history()).toEqual([reading]);
        expect((await w.put(owner, board(two), { isAvailable: true })).status).toBe(200);
        const own = saved(await open(begin(), two, 'PETROL', worker));
        expect(await history(two, 'PETROL', worker)).toEqual([own]);
        saved(await close(own, finish(own), two, 'PETROL', worker));
    });

    test('the latest thirty closed readings never displace older open meters', async () => {
        const start = Date.UTC(2026, 0, 1);
        await w.db.fuelMeterReading.createMany({
            data: Array.from({ length: 33 }, (_, i) => ({
                locationId: one.id, grade: 'PETROL', meter: `P${i}`, opening: '1.000', openedById: owner.id,
                openedAt: new Date(start + i * 60000), openRequestId: randomUUID(), priceGhs: '15.50',
                ...(i < 2 ? {} : {
                    closing: '2.000', closedById: owner.id, closedAt: new Date(start + i * 60000 + 30000),
                    closeRequestId: randomUUID(),
                }),
            })),
        });
        const rows = await history();
        expect(rows).toHaveLength(32);
        expect(rows.filter(r => r.closedAt === null).map(r => r.meter).sort()).toEqual(['P0', 'P1']);
        expect(rows.filter(r => r.closedAt !== null).map(r => r.meter))
            .toEqual(Array.from({ length: 30 }, (_, i) => `P${32 - i}`));
    });
});
