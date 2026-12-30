'use strict';

/**
 * The fuel board on real PostgreSQL through the real routes: what a station
 * has, what it costs, how old that word is, who may say it, and what a driver
 * is shown.
 */
const fs = require('fs');
const path = require('path');
const { rideWorld, HOUR } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run('the fuel board (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let one; let two;

    // `prisma db push` makes the table without the database's own rules. A
    // release installs them from the migration, so they are read from there.
    beforeAll(async () => {
        await w.start();
        const sql = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261230090000_fuel_board', 'migration.sql'), 'utf8');
        for (const [, name, rule] of sql.matchAll(/CONSTRAINT "(ck_\w+)" (CHECK .*?),\r?\n/g)) {
            await w.db.$executeRawUnsafe(`ALTER TABLE "FuelBoardEntry" DROP CONSTRAINT IF EXISTS "${name}"`);
            await w.db.$executeRawUnsafe(`ALTER TABLE "FuelBoardEntry" ADD CONSTRAINT "${name}" ${rule}`);
        }
    }, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        ({ owner, biz } = await w.company('Volta Fuel'));
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { category: 'FUEL', isPubliclyDiscoverable: true } });
        one = await station('Spintex', { isPrimary: true });
        two = await station('Tema');
    });
    const station = (label, over = {}, of = biz) => w.db.businessLocation.create({
        data: { businessProfileId: of.id, label, address: 'Accra', latitude: 5.6, longitude: -0.1, ...over },
    });
    const say = (at, grade, body, by = owner) => w.put(by, `/fuel/stations/${at.id}/grades/${grade}`, body);
    const list = async (by = owner) => (await w.get(by, '/fuel/stations')).body;
    const publicly = async () => (await w.get(owner, `/api/business/${biz.bizId}/locations`)).body.locations;
    const older = (at, hours) => w.db.fuelBoardEntry.updateMany({ where: { locationId: at.id }, data: { saidAt: new Date(Date.now() - hours * HOUR) } });

    test('a station-only role cannot replay a former business-wide grant on any board write', async () => {
        const board = require('../services/businessOS/fuelBoardService');
        await say(one, 'PETROL', { isAvailable: true, priceGhs: '12.50' });
        await say(two, 'PETROL', { isAvailable: true, priceGhs: '13.50' });
        const actor = await w.staff(biz, ['fuel.board.manage']);
        const role = await w.db.businessRole.create({
            data: { businessProfileId: biz.id, key: 'station', label: 'Station', permissions: ['fuel.board.manage'] },
        });
        await w.db.employeeRoleAssignment.create({
            data: { employeeId: actor.employee.id, businessProfileId: biz.id, roleId: role.id, locationId: two.id },
        });
        const initial = await list();
        const input = { businessProfileId: biz.id, actor, locationId: one.id, grade: 'PETROL', body: { priceGhs: '17.33' } };
        const denied = { statusCode: 403, code: 'OUTLET_FORBIDDEN' };
        await expect(board.sayGrade(w.db, input)).rejects.toMatchObject(denied);
        await expect(board.dropGrade(w.db, input)).rejects.toMatchObject(denied);
        await expect(board.stillRight(w.db, input)).rejects.toMatchObject(denied);
        await expect(board.priceEverywhere(w.db, input)).rejects.toMatchObject(denied);
        await expect(board.priceEverywhere(w.db, {
            ...input, body: { ...input.body, expectedStationIds: [one.id, two.id] },
        })).rejects.toMatchObject(denied);
        expect(await list()).toEqual(initial);
        expect(await w.db.auditLog.count({ where: {
            actorId: actor.id, targetId: { in: [biz.id, one.id, two.id] }, action: { startsWith: 'FUEL_' },
        } })).toBe(0);
    });

    test('a station edit waiting on a stock line rechecks the active employee before changing it', async () => {
        await say(one, 'PETROL', { isAvailable: true });
        const actor = await w.staff(biz, ['fuel.board.manage']);
        let update;
        await w.db.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "FuelBoardEntry" WHERE "locationId" = ${one.id} FOR UPDATE`;
            update = Promise.resolve(say(one, 'PETROL', { isAvailable: false }, actor));
            const deadline = Date.now() + 6000;
            for (;;) {
                const [state] = await tx.$queryRaw`
                    SELECT EXISTS (SELECT 1 FROM pg_locks
                    WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`;
                if (state.blocked) break;
                if (Date.now() > deadline) throw new Error('No competing station update');
                await new Promise(resolve => setTimeout(resolve, 15));
            }
            await tx.businessEmployee.update({ where: { id: actor.employee.id }, data: { status: 'SUSPENDED' } });
        }, { timeout: 10000 });
        expect(await update).toMatchObject({ status: 403, body: { code: 'OUTLET_FORBIDDEN' } });
        expect((await list()).stations.find(s => s.id === one.id).board[0].isAvailable).toBe(true);
    }, 15000);

    test('a failed audit rolls back a price change at every station', async () => {
        const board = require('../services/businessOS/fuelBoardService');
        await say(one, 'PETROL', { isAvailable: true, priceGhs: '12.50' });
        await say(two, 'PETROL', { isAvailable: false, priceGhs: '13.50' });
        const initial = await list();
        const unavailable = w.db.$extends({ query: { auditLog: {
            create() { throw new Error('Audit unavailable'); },
        } } });
        await expect(board.priceEverywhere(unavailable, {
            businessProfileId: biz.id, actor: owner, grade: 'PETROL',
            body: { priceGhs: '11.00', expectedStationIds: [one.id, two.id] },
        })).rejects.toThrow('Audit unavailable');
        expect(await list()).toEqual(initial);
    });

    test('a station starts with nothing said, not with "finished"', async () => {
        const body = await list();
        expect(body.stations.map((s) => [s.label, s.board])).toEqual([['Spintex', []], ['Tema', []]]);
        expect(body.grades.map((g) => [g.id, g.unit])).toEqual([['PETROL', 'litre'], ['PREMIUM', 'litre'], ['DIESEL', 'litre'], ['LPG', 'kilogram']]);
        expect((await publicly()).map((l) => l.fuel)).toEqual([[], []]);
    });

    test('there is some, at a price; then it is finished and the price stays', async () => {
        const said = await say(one, 'petrol', { isAvailable: true, priceGhs: '15.5' });
        expect(said.status).toBe(200);
        expect(said.body.station.board).toEqual([expect.objectContaining({ grade: 'PETROL', state: 'AVAILABLE', priceGhs: '15.50', unit: 'litre' })]);
        const pricedAt = said.body.station.board[0].pricedAt;
        const finished = await say(one, 'PETROL', { isAvailable: false });
        expect(finished.body.station.board[0]).toMatchObject({ state: 'FINISHED', priceGhs: '15.50', pricedAt });
        const bare = await say(one, 'PETROL', { isAvailable: true, priceGhs: null });
        expect(bare.body.station.board[0]).toMatchObject({ state: 'AVAILABLE', priceGhs: null, pricedAt: null });
        expect(await w.db.auditLog.count({ where: { action: 'FUEL_BOARD_CHANGED', targetId: one.id, actorId: owner.id } })).toBe(3);
    });

    test('a price alone changes the price and says nothing about stock', async () => {
        const early = await say(one, 'PETROL', { priceGhs: '15' });
        expect([early.status, early.body.code]).toEqual([400, 'AVAILABLE_REQUIRED']);
        await say(one, 'PETROL', { isAvailable: true });
        await older(one, 13);
        const res = await say(one, 'PETROL', { priceGhs: '15' });
        expect(res.body.station.board[0]).toMatchObject({ state: 'NOT_CONFIRMED', priceGhs: '15.00' });
        expect((await say(one, 'PETROL', { priceGhs: null })).body.station.board[0]).toMatchObject({ state: 'NOT_CONFIRMED', priceGhs: null });
    });

    test('a stale confirmation cannot renew a price or availability the worker did not see', async () => {
        await say(one, 'petrol', { isAvailable: true, priceGhs: '15.50' });
        await say(one, 'diesel', { isAvailable: false });
        await older(one, 18);
        const path = '/fuel/stations/' + one.id + '/still-right';
        const petrol = { grade: 'PETROL', isAvailable: true, priceGhs: '15.50' };
        const diesel = { grade: 'DIESEL', isAvailable: false, priceGhs: null };
        const rows = () => w.db.fuelBoardEntry.findMany({ where: { locationId: one.id }, orderBy: { grade: 'asc' } });
        const before = await rows();
        for (const expectedBoard of [null, [], [petrol], [petrol, petrol], [petrol, { ...diesel, isAvailable: true }],
            [diesel, { ...petrol, priceGhs: '14.50' }], [petrol, { ...diesel, priceGhs: undefined }]]) {
            const refused = await w.post(owner, path, { expectedBoard });
            expect(refused.status).toBe(409);
            expect(refused.body.code).toBe('BOARD_CHANGED');
        }
        expect(await rows()).toEqual(before);
        const ok = await w.post(owner, path, { expectedBoard: [diesel, petrol] });
        expect(ok.status).toBe(200);
        expect((await rows())[0].saidAt.getTime()).toBeGreaterThan(before[0].saidAt.getTime());
    });

    test('an old word is not repeated as if it were true', async () => {
        await say(one, 'PETROL', { isAvailable: true, priceGhs: 15.5 });
        await say(one, 'DIESEL', { isAvailable: false });
        await older(one, -1);
        expect((await publicly())[0].fuel.map((f) => f.state)).toEqual(['NOT_CONFIRMED', 'NOT_CONFIRMED']);
        expect((await list()).stations.find(s => s.id === one.id).board.map(f => f.state)).toEqual(['NOT_CONFIRMED', 'NOT_CONFIRMED']);
        await older(one, 11);
        expect((await publicly())[0].fuel.map((f) => f.state)).toEqual(['AVAILABLE', 'FINISHED']);
        await older(one, 13);
        const [line] = (await publicly())[0].fuel;
        expect(line).toMatchObject({ grade: 'PETROL', state: 'NOT_CONFIRMED', priceGhs: '15.50' });
        // A driver is not told what the old word was; the station is.
        expect('isAvailable' in line).toBe(false);
        expect((await list()).stations.find((s) => s.id === one.id).board[0]).toMatchObject({ state: 'NOT_CONFIRMED', isAvailable: true });
        // One tap says it is all still so.
        const again = await w.post(owner, `/fuel/stations/${one.id}/still-right`);
        expect(again.status).toBe(200);
        expect(again.body.station.board.map((f) => f.state)).toEqual(['AVAILABLE', 'FINISHED']);
        // The price of diesel was never given, and that did not make one.
        expect(again.body.station.board[1]).toMatchObject({ priceGhs: null, pricedAt: null });
        const empty = await w.post(owner, `/fuel/stations/${two.id}/still-right`);
        expect([empty.status, empty.body.code]).toEqual([409, 'BOARD_EMPTY']);
    });

    test('the station nobody spoke about longest comes first', async () => {
        await say(one, 'PETROL', { isAvailable: true });
        await say(two, 'PETROL', { isAvailable: true });
        await older(two, 5);
        expect((await list()).stations.map((s) => s.label)).toEqual(['Tema', 'Spintex']);
    });

    test.each([
        ['no word on whether there is any', 'PETROL', {}, 'AVAILABLE_REQUIRED'],
        ['a word that is no yes or no', 'PETROL', { isAvailable: 'yes' }, 'AVAILABLE_REQUIRED'],
        ['an unknown fuel', 'WATER', { isAvailable: true }, 'GRADE_UNKNOWN'],
        ['a price of nothing', 'PETROL', { isAvailable: true, priceGhs: 0 }, 'PRICE_INVALID'],
        ['a price below nothing', 'PETROL', { isAvailable: true, priceGhs: -3 }, 'PRICE_INVALID'],
        ['three decimals', 'PETROL', { isAvailable: true, priceGhs: '15.555' }, 'PRICE_INVALID'],
        ['a price that is no number', 'PETROL', { isAvailable: true, priceGhs: { a: 1 } }, 'PRICE_INVALID'],
        ['a price with its point missing', 'PETROL', { isAvailable: true, priceGhs: '1550' }, 'PRICE_TOO_HIGH'],
    ])('%s is refused and nothing is kept', async (_, grade, body, code) => {
        const res = await say(one, grade, body);
        expect([res.status, res.body.code]).toEqual([400, code]);
        expect(await w.db.fuelBoardEntry.count({ where: { locationId: one.id } })).toBe(0);
    });

    test('not sold here any more takes the line away', async () => {
        await say(one, 'LPG', { isAvailable: true });
        const gone = await w.delete(owner, `/fuel/stations/${one.id}/grades/LPG`);
        expect([gone.status, gone.body.station.board]).toEqual([200, []]);
        expect((await w.delete(owner, `/fuel/stations/${one.id}/grades/LPG`)).status).toBe(200);
    });

    test('one price everywhere reaches the stations that sell it, and does not say there is any', async () => {
        await say(one, 'PETROL', { isAvailable: false, priceGhs: '15' });
        await say(two, 'DIESEL', { isAvailable: true, priceGhs: '16' });
        await older(one, 13);
        const res = await w.put(owner, '/fuel/grades/PETROL/price', { priceGhs: '14.75' });
        expect([res.status, res.body.changed]).toEqual([200, 1]);
        expect(res.body.stations.find((s) => s.id === one.id).board[0]).toMatchObject({ priceGhs: '14.75', state: 'NOT_CONFIRMED' });
        expect(res.body.stations.find((s) => s.id === two.id).board).toEqual([expect.objectContaining({ grade: 'DIESEL', priceGhs: '16.00' })]);
        const none = await w.put(owner, '/fuel/grades/LPG/price', { priceGhs: '14.75' });
        expect([none.status, none.body.code]).toEqual([409, 'NOBODY_SELLS_IT']);
    });

    test('a bulk price covers exactly the active sellers seen in the editor, even when the count is unchanged', async () => {
        const third = await station('Osu');
        await say(one, 'PETROL', { isAvailable: false, priceGhs: '15' });
        await say(two, 'PETROL', { isAvailable: true, priceGhs: '16' });
        await say(third, 'PETROL', { isAvailable: true, priceGhs: '17' });
        await w.db.businessLocation.update({ where: { id: two.id }, data: { isActive: false } });
        const price = (expectedStationIds) => w.put(owner, '/fuel/grades/PETROL/price', { priceGhs: '14.75', expectedStationIds });
        const audits = () => w.db.auditLog.count({ where: { action: 'FUEL_PRICE_CHANGED_EVERYWHERE', targetId: biz.id } });
        for (const ids of [[one.id, two.id], [one.id], [one.id, two.id, third.id]]) {
            const res = await price(ids);
            expect([res.status, res.body.code]).toEqual([409, 'STATION_SET_CHANGED']);
        }
        expect(await audits()).toBe(0);
        const prices = async () => {
            const rows = await w.db.fuelBoardEntry.findMany({ where: { locationId: { in: [one.id, two.id, third.id] } } });
            return Object.fromEntries(rows.map((row) => [row.locationId, Number(row.priceGhs)]));
        };
        expect(await prices()).toEqual({ [one.id]: 15, [two.id]: 16, [third.id]: 17 });
        const ok = await price([third.id, one.id]);
        expect([ok.status, ok.body.changed]).toEqual([200, 2]);
        expect(await prices()).toEqual({ [one.id]: 14.75, [two.id]: 16, [third.id]: 14.75 });
        expect(await audits()).toBe(1);
    });

    test('an invalid station list never falls back to changing every price', async () => {
        await say(one, 'PETROL', { isAvailable: true, priceGhs: '15' });
        for (const expectedStationIds of [null, one.id, [], [''], [1], [one.id, one.id]]) {
            const res = await w.put(owner, '/fuel/grades/PETROL/price', { priceGhs: '14.75', expectedStationIds });
            expect([res.status, res.body.code]).toEqual([400, 'STATION_SET_INVALID']);
        }
        expect((await list()).stations.find((s) => s.id === one.id).board[0].priceGhs).toBe('15.00');
    });

    test('only with the right, only in the own business, only for a fuel station', async () => {
        const without = await w.staff(biz, ['orders.view']);
        expect((await say(one, 'PETROL', { isAvailable: true }, without)).status).toBe(403);
        expect((await w.get(without, '/fuel/stations')).status).toBe(403);
        const attendant = await w.staff(biz, ['fuel.board.manage']);
        expect((await say(one, 'PETROL', { isAvailable: true }, attendant)).status).toBe(200);

        const other = await w.company('Other Fuel');
        await w.db.businessProfile.update({ where: { id: other.biz.id }, data: { category: 'FUEL' } });
        expect((await say(one, 'PETROL', { isAvailable: false }, other.owner)).status).toBe(403);
        expect((await w.post(other.owner, `/fuel/stations/${one.id}/still-right`)).status).toBe(403);
        expect((await publicly())[0].fuel[0].state).toBe('AVAILABLE');

        const shop = await w.company('A Shop');
        const branch = await station('Shop', {}, shop.biz);
        const refused = await say(branch, 'PETROL', { isAvailable: true }, shop.owner);
        expect([refused.status, refused.body.code]).toEqual([409, 'NOT_A_FUEL_BUSINESS']);
        const [plain] = (await w.get(owner, `/api/business/${shop.biz.bizId}/locations`)).body.locations;
        expect('fuel' in plain).toBe(false);
    });

    test('a person who works at one station sees and changes only that one', async () => {
        const person = await w.staff(biz, []);
        const role = await w.db.businessRole.create({ data: { businessProfileId: biz.id, key: 'pump', label: 'Pump', permissions: ['fuel.board.manage'] } });
        await w.db.employeeRoleAssignment.create({ data: { employeeId: person.employee.id, businessProfileId: biz.id, roleId: role.id, locationId: two.id } });
        expect(await list(person)).toMatchObject({ everyStation: false, stations: [{ label: 'Tema' }] });
        expect((await list()).everyStation).toBe(true);
        expect((await say(two, 'PETROL', { isAvailable: true }, person)).status).toBe(200);
        expect((await say(one, 'PETROL', { isAvailable: true }, person)).status).toBe(403);
        expect((await w.put(person, '/fuel/grades/PETROL/price', { priceGhs: '15' })).status).toBe(403);
    });

    test('a business-wide orders assignment cannot widen a station-specific fuel grant', async () => {
        const person = await w.staff(biz, ['fuel.board.manage']);
        const assign = async (key, permission, locationId) => {
            const role = await w.db.businessRole.create({ data: { businessProfileId: biz.id, key, label: key, permissions: [permission] } });
            return w.db.employeeRoleAssignment.create({ data: { employeeId: person.employee.id, businessProfileId: biz.id, roleId: role.id, locationId } });
        };
        await assign('orders', 'orders.view', null);
        const pump = await assign('pump', 'fuel.board.manage', two.id);
        const entries = async () => [
            (await w.get(person, '/employees/me')).body.employee.effectivePermissions,
            (await w.get(person, '/api/business/me')).body.access.permissions,
        ];
        await w.db.businessEmployee.update({ where: { id: person.employee.id }, data: { permissions: [] } });
        for (const rights of await entries()) expect(rights).toEqual(['fuel.board.manage']);
        await w.db.businessEmployee.update({ where: { id: person.employee.id }, data: { permissions: ['orders.view'] } });
        for (const rights of await entries()) expect(rights).toEqual(expect.arrayContaining(['orders.view', 'fuel.board.manage']));
        await w.db.businessEmployee.update({ where: { id: person.employee.id }, data: { permissions: ['orders.view', 'fuel.board.manage'] } });
        expect(await list(person)).toMatchObject({ everyStation: false, stations: [{ id: two.id }] });
        expect((await say(two, 'PETROL', { isAvailable: true, priceGhs: '14' }, person)).status).toBe(200);
        expect((await say(one, 'PETROL', { priceGhs: '16' }, person)).status).toBe(403);
        expect((await w.put(person, '/fuel/grades/PETROL/price', { priceGhs: '17' })).status).toBe(403);
        await w.db.employeeRoleAssignment.update({ where: { id: pump.id }, data: { revokes: ['fuel.board.manage'] } });
        for (const rights of await entries()) {
            expect(rights).toContain('orders.view');
            expect(rights).not.toContain('fuel.board.manage');
        }
        expect((await w.get(person, '/fuel/stations')).status).toBe(403);
        expect((await say(two, 'PETROL', { priceGhs: '18' }, person)).status).toBe(403);
        const stations = (await list()).stations;
        expect(stations.find(s => s.id === one.id).board).toHaveLength(0);
        expect(stations.find(s => s.id === two.id).board[0].priceGhs).toBe('14.00');
    });

    test('a driver sees the board on the map and never who wrote it', async () => {
        // A town of its own: the stations of the other tests stand elsewhere.
        await w.db.businessLocation.update({ where: { id: one.id }, data: { latitude: 9.4, longitude: -0.8 } });
        await say(one, 'PETROL', { isAvailable: true, priceGhs: '15.50' });
        const near = (await w.get(owner, '/api/business/search/nearby?lat=9.4&lng=-0.8&category=FUEL')).body.locations;
        const seen = near.find((l) => l.id === one.id);
        expect(seen.fuel).toEqual([{ grade: 'PETROL', label: 'Petrol', unit: 'litre', state: 'AVAILABLE', saidAt: expect.any(String), priceGhs: '15.50', pricedAt: expect.any(String) }]);
        expect(JSON.stringify([near, await publicly()])).not.toMatch(/saidBy|pricedBy/);
        // The station's own people do see it.
        expect((await list()).stations.find((s) => s.id === one.id).board[0].saidBy).toBeTruthy();
    });

    test('the database itself refuses an unknown fuel and a price without its day', async () => {
        const row = { locationId: one.id, isAvailable: true, saidAt: new Date() };
        await expect(w.db.fuelBoardEntry.create({ data: { ...row, grade: 'WATER' } })).rejects.toThrow();
        await expect(w.db.fuelBoardEntry.create({ data: { ...row, grade: 'PETROL', priceGhs: '15' } })).rejects.toThrow();
        await expect(w.db.fuelBoardEntry.create({ data: { ...row, grade: 'PETROL', priceGhs: '0', pricedAt: new Date() } })).rejects.toThrow();
    });
});
