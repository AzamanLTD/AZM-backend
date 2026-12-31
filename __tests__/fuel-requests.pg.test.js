'use strict';

// Exercise the actual routes and outlet grants. Only delivery of the notices
// is replaced, so the tests can check exactly who would receive each one.
jest.mock('../services/fuelRequestNotices', () => ({
    ...jest.requireActual('../services/fuelRequestNotices'),
    notifyStaff: jest.fn(async (_app, ids) => ids.length),
    notifyCustomer: jest.fn(async () => true),
}));

const { randomUUID } = require('node:crypto');
const { notifyStaff, notifyCustomer } = require('../services/fuelRequestNotices');
const { rideWorld } = require('./helpers/ride');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const root = '/api/business/fuel-requests';
const right = 'fuel.board.manage';

run('station amount requests (PostgreSQL)', () => {
    const w = rideWorld();
    let owner; let biz; let north; let south; let driver;

    const station = label => w.db.businessLocation.create({
        data: { businessProfileId: biz.id, label, address: 'Accra', latitude: 5.6, longitude: -0.1 },
    });
    const mark = (location, grade, isAvailable) => w.put(owner,
        `/fuel/stations/${location.id}/grades/${grade}`, { isAvailable });
    const terms = (extra = {}) => ({
        businessProfileId: biz.id, locationId: north.id, requestId: randomUUID(),
        grade: 'PETROL', amountGhs: '125.05', ...extra,
    });
    const ask = (body = terms(), person = driver) => w.post(person, root, body);
    const cancel = (request, person = driver) => w.post(person, `${root}/${request.id}/cancel`, {});
    const acknowledge = (request, person = owner, at = north) => w.post(person,
        `/fuel/stations/${at.id}/requests/${request.id}/acknowledge`, {});
    const readRequest = (request, person = owner, at = north) => w.get(person,
        `/fuel/stations/${at.id}/requests/${request.id}`);
    const saved = result => {
        expect(result.status).toBe(200);
        expect(result.body.success).toBe(true);
        return result.body.request;
    };
    const current = async (person = driver) => saved(await w.get(person, `${root}/current`));
    const queue = async (person = owner) => {
        const result = await w.get(person, '/fuel/requests');
        expect(result.status).toBe(200);
        expect(result.headers['cache-control']).toBe('no-store');
        expect(result.body.success).toBe(true);
        return result.body.requests;
    };
    const count = () => w.db.fuelRequest.count({ where: { userId: driver.id } });
    const record = request => w.db.fuelRequest.findUniqueOrThrow({ where: { id: request.id } });
    const board = () => w.db.fuelBoardEntry.findMany({ where: { locationId: north.id } });
    const attendant = async location => {
        const person = await w.staff(biz, []);
        const role = await w.db.businessRole.create({
            data: { businessProfileId: biz.id, key: `station-${person.id}`, label: 'Station', permissions: [right] },
        });
        const assignment = await w.db.employeeRoleAssignment.create({
            data: { employeeId: person.employee.id, businessProfileId: biz.id, roleId: role.id, locationId: location.id },
        });
        return { person, assignment };
    };

    beforeAll(w.start, 120000);
    afterAll(w.stop, 120000);
    beforeEach(async () => {
        notifyStaff.mockClear();
        notifyCustomer.mockClear();
        ({ owner, biz } = await w.company('Volta Fuel'));
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { category: 'FUEL', isPubliclyDiscoverable: true } });
        north = await station('Spintex');
        south = await station('Tema');
        driver = await w.person();
        expect((await mark(north, 'PETROL', true)).status).toBe(200);
        expect((await mark(south, 'PETROL', true)).status).toBe(200);
    });

    test('a request needs no posted price and only the right station receives and acknowledges it', async () => {
        const here = await attendant(north);
        const elsewhere = await attendant(south);
        const before = await board();
        expect(before[0].priceGhs).toBeNull();
        expect(await current()).toBeNull();
        const request = saved(await ask());
        expect(request).toMatchObject({
            id: expect.any(String), businessProfileId: biz.id, locationId: north.id, station: north.label,
            grade: 'PETROL', amountGhs: '125.05', reference: expect.stringMatching(/^[A-Z0-9]{6}$/),
            status: 'PENDING', acknowledgedAt: null,
        });
        expect(new Date(request.createdAt).toISOString()).toBe(request.createdAt);
        expect(new Date(request.expiresAt).toISOString()).toBe(request.expiresAt);
        expect(Date.parse(request.expiresAt) - Date.parse(request.createdAt)).toBe(600000);
        expect(await current()).toEqual(request);
        expect(notifyStaff).toHaveBeenCalledTimes(1);
        expect(notifyStaff.mock.calls[0][1]).toEqual([owner.id, here.person.id]);
        expect(notifyStaff.mock.calls[0][2]).toBe(biz.id);
        expect(notifyCustomer).not.toHaveBeenCalled();
        expect(await queue(elsewhere.person)).toEqual([]);
        const pending = await queue(here.person);
        expect(pending).toEqual([request]);
        expect(JSON.stringify(pending)).not.toMatch(/"userId"|"requestId"|"phoneNumber"|"acknowledgedBy"/);
        expect((await acknowledge(request, elsewhere.person)).status).toBe(403);
        expect((await acknowledge(request, owner, south)).status).toBe(404);
        const accepted = saved(await acknowledge(request, here.person));
        expect(accepted).toMatchObject({ ...request, status: 'ACKNOWLEDGED', acknowledgedAt: expect.any(String) });
        expect(new Date(accepted.acknowledgedAt).toISOString()).toBe(accepted.acknowledgedAt);
        expect(saved(await acknowledge(request, here.person))).toEqual(accepted);
        expect((await acknowledge(request, owner)).status).toBe(409);
        expect((await record(request)).acknowledgedBy).toBe(here.person.id);
        expect(notifyCustomer).toHaveBeenCalledTimes(1);
        expect(notifyCustomer.mock.calls[0][1]).toBe(driver.id);
        expect(await current()).toEqual(accepted);
        expect(await queue()).toEqual([]);
        expect((await cancel(request)).status).toBe(409);
        expect(await board()).toEqual(before);
        expect(await w.db.transactionHistory.count({ where: { userId: driver.id } })).toBe(0);
        const now = Date.now();
        await w.db.fuelRequest.update({
            where: { id: request.id },
            data: { createdAt: new Date(now - 601000), acknowledgedAt: new Date(now - 60000), expiresAt: new Date(now - 1000) },
        });
        expect(await current()).toBeNull();
        expect((await readRequest(request, here.person)).status).toBe(404);
    });

    test('only the confirming attendant can recover a lost reply within the live window', async () => {
        const { person, assignment } = await attendant(north);
        const elsewhere = await attendant(south);
        const request = saved(await ask());
        expect(saved(await readRequest(request, person))).toEqual(request);
        expect((await readRequest(request, elsewhere.person)).status).toBe(403);
        expect((await readRequest(request, owner, south)).status).toBe(404);
        const accepted = saved(await acknowledge(request, person));
        expect(await queue(person)).toEqual([]);
        const recovery = await readRequest(request, person);
        expect(recovery.headers['cache-control']).toBe('no-store');
        expect(saved(recovery)).toEqual(accepted);
        expect(recovery.text).not.toMatch(/"userId"|"requestId"|"phoneNumber"|"acknowledgedBy"/);
        expect((await readRequest(request, owner)).status).toBe(404);
        await w.db.employeeRoleAssignment.update({ where: { id: assignment.id }, data: { revokes: [right] } });
        expect((await readRequest(request, person)).status).toBe(403);
        expect(notifyCustomer).toHaveBeenCalledTimes(1);
        expect((await record(request)).acknowledgedAt.toISOString()).toBe(accepted.acknowledgedAt);
    });

    test('an open shift separates the station queue from the worker’s own responses', async () => {
        const { shiftBrief } = require('../services/businessOS/shiftBrief');
        const { person, assignment } = await attendant(north);
        const start = new Date(Date.now() - 60000);
        const shift = await w.db.shift.create({ data: {
            businessProfileId: biz.id, employeeId: person.employee.id, userId: person.id,
            locationId: north.id, shiftDate: start, startTime: start, clockInTime: start,
            endTime: new Date(Date.now() + 3600000), status: 'CLOCKED_IN',
        } });
        const brief = () => shiftBrief(w.db, { businessProfileId: biz.id, userId: person.id, shiftId: shift.id });
        const request = saved(await ask());
        saved(await ask(terms({ locationId: south.id }), await w.person()));
        const other = saved(await ask(terms(), await w.person()));
        saved(await acknowledge(other, owner));
        const before = await brief();
        expect(before.metrics.slice(2)).toEqual([
            { label: 'Waiting at station', value: 1 }, { label: 'You acknowledged', value: 0 },
        ]);
        expect(before.items).toEqual([]);
        saved(await acknowledge(request, person));
        expect((await brief()).metrics.slice(2)).toEqual([
            { label: 'Waiting at station', value: 0 }, { label: 'You acknowledged', value: 1 },
        ]);
        await w.db.employeeRoleAssignment.update({ where: { id: assignment.id }, data: { revokes: [right] } });
        expect((await brief()).metrics).toHaveLength(2);
    });

    test('queue continuation handles tied timestamps, an absent boundary and a different outlet grant', async () => {
        const { person, assignment } = await attendant(north);
        const users = await w.db.user.createManyAndReturn({
            data: Array.from({ length: 102 }, (_, i) => ({
                username: `fuelqueue${i}`, email: `fuelqueue${i}@example.test`, password: driver.password,
            })),
            select: { id: true },
        });
        const now = Date.now();
        const rows = users.map(({ id }, i) => ({
            id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
            userId: id, requestId: randomUUID(), reference: `Q${String(i).padStart(5, '0')}`,
            locationId: i === 100 ? south.id : north.id, grade: 'PETROL', amountGhs: '25.00',
            createdAt: new Date(i === 101 ? now : now - 1000), expiresAt: new Date(now + 599000),
        }));
        await w.db.fuelRequest.createMany({ data: rows });
        const first = await w.get(owner, '/fuel/requests');
        expect(first.status).toBe(200);
        expect(first.body.requests.map(row => row.id)).toEqual(rows.slice(0, 100).map(row => row.id));
        expect(first.body.nextCursor).toMatch(/^[a-zA-Z0-9_-]+$/);
        const cursorPage = `/fuel/requests?cursor=${first.body.nextCursor}`;
        await w.db.fuelRequest.delete({ where: { id: rows[99].id } });
        const next = await w.get(owner, cursorPage);
        expect(next.status).toBe(200);
        expect(next.body.requests.map(row => row.id)).toEqual([rows[100].id, rows[101].id]);
        expect(next.body.nextCursor).toBeUndefined();
        expect(saved(await readRequest(rows[100], owner, south))).toEqual(next.body.requests[0]);
        const scoped = await w.get(person, cursorPage);
        expect(scoped.status).toBe(200);
        expect(scoped.body.requests).toEqual([next.body.requests[1]]);
        await w.db.employeeRoleAssignment.update({ where: { id: assignment.id }, data: { revokes: [right] } });
        expect((await w.get(person, cursorPage)).status).toBe(403);
        await w.db.fuelRequest.update({ where: { id: rows[100].id }, data: { expiresAt: new Date(now) } });
        expect((await w.get(owner, cursorPage)).body.requests).toEqual([next.body.requests[1]]);
        expect(notifyCustomer).not.toHaveBeenCalled();
        expect(notifyStaff).not.toHaveBeenCalled();
    });

    test('identical simultaneous submissions and later retries reuse one reference and one notification', async () => {
        const body = terms();
        const [first, second] = (await Promise.all([ask(body), ask(body)])).map(saved);
        expect(first).toEqual(second);
        expect(saved(await ask(body))).toEqual(first);
        expect((await ask({ ...body, amountGhs: '125.06' })).status).toBe(409);
        expect((await ask({ ...body, locationId: south.id })).status).toBe(409);
        expect(await count()).toBe(1);
        expect(notifyStaff).toHaveBeenCalledTimes(1);
        expect(await queue()).toEqual([first]);
    });

    test('different stations competing for the same customer cannot both open a request', async () => {
        const results = await Promise.all([ask(), ask(terms({ locationId: south.id }))]);
        expect(results.map(result => result.status).sort()).toEqual([200, 409]);
        const winner = saved(results.find(result => result.status === 200));
        expect(await current()).toEqual(winner);
        expect(await count()).toBe(1);
        expect(notifyStaff).toHaveBeenCalledTimes(1);
    });

    test('another customer cannot read or cancel the request and cancellation frees the next request', async () => {
        const other = await w.person();
        const request = saved(await ask());
        expect(await current(other)).toBeNull();
        expect((await cancel(request, other)).status).toBe(404);
        expect(await current()).toEqual(request);
        expect(saved(await cancel(request))).toMatchObject({ id: request.id, status: 'CANCELLED' });
        expect((await readRequest(request)).status).toBe(404);
        const firstCancellation = (await record(request)).cancelledAt;
        expect(saved(await cancel(request)).status).toBe('CANCELLED');
        expect((await record(request)).cancelledAt).toEqual(firstCancellation);
        expect(await current()).toBeNull();
        expect(await queue()).toEqual([]);
        expect((await acknowledge(request)).status).toBe(409);
        expect(notifyCustomer).not.toHaveBeenCalled();
        const next = saved(await ask(terms({ amountGhs: '0.01' })));
        expect(next.id).not.toBe(request.id);
        expect(next.amountGhs).toBe('0.01');
        expect(await current()).toEqual(next);
    });

    test('cancellation and acknowledgement race to exactly one terminal outcome', async () => {
        const request = saved(await ask());
        const results = await Promise.all([cancel(request), acknowledge(request)]);
        expect(results.map(result => result.status).sort()).toEqual([200, 409]);
        const winner = saved(results.find(result => result.status === 200));
        const row = await record(request);
        expect([row.cancelledAt, row.acknowledgedAt].filter(Boolean)).toHaveLength(1);
        expect(winner.status).toBe(row.cancelledAt ? 'CANCELLED' : 'ACKNOWLEDGED');
        expect(notifyCustomer).toHaveBeenCalledTimes(row.cancelledAt ? 0 : 1);
        expect(await queue()).toEqual([]);
    });

    async function whileBlocked(request, action, change, lockStation = false) {
        let pending;
        await w.db.$transaction(async tx => {
            if (lockStation) await tx.$queryRaw`SELECT id FROM "BusinessLocation" WHERE id = ${request.id} FOR UPDATE`;
            else await tx.$queryRaw`SELECT id FROM "FuelRequest" WHERE id = ${request.id} FOR UPDATE`;
            pending = Promise.resolve(action());
            // Wait for the actual competing statement, without relying on HTTP timing.
            const deadline = Date.now() + 6000;
            for (;;) {
                const [state] = await tx.$queryRaw`
                    SELECT EXISTS (
                        SELECT 1 FROM pg_locks
                        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                    ) AS blocked`;
                if (state.blocked) break;
                if (Date.now() > deadline) throw new Error('The action did not contend for the request');
                await new Promise(resolve => setTimeout(resolve, 15));
            }
            await change(tx);
        }, { timeout: 10000 });
        return pending;
    }

    test('a stock report committed while the driver waits prevents a stale request and alert', async () => {
        const response = await whileBlocked(north, () => ask(), async tx => {
            await tx.fuelBoardEntry.update({
                where: { locationId_grade: { locationId: north.id, grade: 'PETROL' } },
                data: { isAvailable: false, saidAt: new Date() },
            });
        }, true);
        expect(response).toMatchObject({ status: 409, body: { code: 'GRADE_FINISHED' } });
        expect(await count()).toBe(0);
        expect(notifyStaff).not.toHaveBeenCalled();
    }, 15000);

    test.each(['expire', 'revoke'])('an attendant cannot confirm after a change during the wait (%s)', async change => {
        const { person, assignment } = await attendant(north);
        const previous = saved(await ask());
        expect(saved(await acknowledge(previous, person)).status).toBe('ACKNOWLEDGED');
        expect(notifyCustomer).toHaveBeenCalledTimes(1);
        notifyCustomer.mockClear();
        const request = saved(await ask());
        expect(await queue(person)).toEqual([request]);
        const answer = await whileBlocked(request, () => acknowledge(request, person), async tx => {
            if (change === 'expire') {
                const end = Date.now();
                await tx.fuelRequest.update({
                    where: { id: request.id }, data: { createdAt: new Date(end - 600000), expiresAt: new Date(end) },
                });
            } else {
                await tx.employeeRoleAssignment.update({ where: { id: assignment.id }, data: { revokes: [right] } });
            }
        });
        if (change === 'revoke') {
            expect(answer).toMatchObject({ status: 403, body: { code: 'OUTLET_FORBIDDEN' } });
            expect((await acknowledge(previous, person)).status).toBe(403);
            expect(await queue()).toEqual([request]);
        } else {
            expect(answer).toMatchObject({ status: 409, body: { code: 'REQUEST_CHANGED' } });
            expect(await queue()).toEqual([]);
        }
        expect(await record(request)).toMatchObject({ cancelledAt: null, acknowledgedAt: null, acknowledgedBy: null });
        expect(notifyCustomer).not.toHaveBeenCalled();
    }, 15000);

    test('cancellation cannot backdate its result when the request expires waiting for a row lock', async () => {
        const request = saved(await ask());
        const pending = whileBlocked(request, () => cancel(request), async tx => {
            // Move the ten-minute window to end during the wait.
            const end = Date.now();
            await tx.fuelRequest.update({
                where: { id: request.id }, data: { createdAt: new Date(end - 600000), expiresAt: new Date(end) },
            });
        });
        expect(await pending).toMatchObject({ status: 409, body: { code: 'REQUEST_CHANGED' } });
        expect(await record(request)).toMatchObject({ cancelledAt: null, acknowledgedAt: null });
        expect(await current()).toBeNull();
        expect(await queue()).toEqual([]);
        expect(notifyCustomer).not.toHaveBeenCalled();
    });

    test('expiry removes a request from the station and permits another request without acknowledging it', async () => {
        const request = saved(await ask());
        const now = Date.now();
        await w.db.fuelRequest.update({
            where: { id: request.id },
            data: { createdAt: new Date(now - 601000), expiresAt: new Date(now - 1000) },
        });
        expect(await current()).toBeNull();
        expect(await queue()).toEqual([]);
        expect((await acknowledge(request)).status).toBe(409);
        expect((await cancel(request)).status).toBe(409);
        expect(notifyCustomer).not.toHaveBeenCalled();
        expect(saved(await ask()).id).not.toBe(request.id);
    });

    test('a revoked station grant and an unrelated job cannot read or acknowledge the queue', async () => {
        const { person, assignment } = await attendant(north);
        const unrelated = await w.staff(biz, ['orders.view']);
        const request = saved(await ask());
        expect(await queue(person)).toEqual([request]);
        await w.db.employeeRoleAssignment.update({ where: { id: assignment.id }, data: { revokes: [right] } });
        for (const denied of [person, unrelated]) {
            expect((await w.get(denied, '/fuel/requests')).status).toBe(403);
            expect((await acknowledge(request, denied)).status).toBe(403);
        }
        expect(notifyCustomer).not.toHaveBeenCalled();
        expect(await queue()).toEqual([request]);
    });

    test('the requester cannot act as their own attendant or count as a recipient', async () => {
        const alone = await ask(terms(), owner);
        expect([alone.status, alone.body.code]).toEqual([409, 'NO_ATTENDANT']);
        expect(notifyStaff).not.toHaveBeenCalled();
        const { person } = await attendant(north);
        const request = saved(await ask(terms(), owner));
        expect(notifyStaff.mock.calls[0][1]).toEqual([person.id]);
        expect(await queue(owner)).toEqual([]);
        expect((await readRequest(request, owner)).status).toBe(404);
        expect((await acknowledge(request, owner)).status).toBe(404);
        expect(await queue(person)).toEqual([request]);
    });

    test('malformed amounts, grades and retry keys create neither a request nor a notice', async () => {
        for (const amountGhs of [null, {}, 12.5, '0.00', '-1.00', '1e2', '1', '1.2', '1.234', '1000000.00']) {
            expect((await ask(terms({ amountGhs }))).status).toBe(400);
        }
        expect((await ask(terms({ grade: 'WATER' }))).status).toBe(400);
        expect((await ask(terms({ requestId: 'invalid' }))).status).toBe(400);
        expect(await count()).toBe(0);
        expect(notifyStaff).not.toHaveBeenCalled();
    });

    test('a fresh sold-out grade and an inactive or mismatched station cannot accept requests', async () => {
        expect((await mark(north, 'PETROL', false)).status).toBe(200);
        expect((await ask()).status).toBe(409);
        expect((await ask(terms({ businessProfileId: randomUUID(), locationId: south.id }))).status).toBe(404);
        await w.db.businessLocation.update({ where: { id: south.id }, data: { isActive: false } });
        expect((await ask(terms({ locationId: south.id }))).status).toBe(404);
        expect(await count()).toBe(0);
        expect(notifyStaff).not.toHaveBeenCalled();
    });

    test('a sold-out report after submission blocks acknowledgement and leaves cancellation available', async () => {
        const { person } = await attendant(north);
        const request = saved(await ask());
        expect((await mark(north, 'PETROL', false)).status).toBe(200);
        for (const who of [owner, person]) {
            const blocked = await acknowledge(request, who);
            expect(blocked.status).toBe(409);
            expect(blocked.body).toMatchObject({ success: false, code: 'GRADE_FINISHED' });
        }
        expect(await current()).toEqual(request);
        expect(await record(request)).toMatchObject({ acknowledgedAt: null, acknowledgedBy: null });
        expect(saved(await cancel(request)).status).toBe('CANCELLED');
        expect((await acknowledge(request)).body.code).toBe('REQUEST_CHANGED');
        expect(notifyCustomer).not.toHaveBeenCalled();
    });

    test('a sale of another grade or a different station does not block this request', async () => {
        const request = saved(await ask());
        expect((await mark(south, 'PETROL', false)).status).toBe(200);
        expect((await mark(north, 'DIESEL', false)).status).toBe(200);
        expect(saved(await acknowledge(request)).status).toBe('ACKNOWLEDGED');
        expect(notifyCustomer).toHaveBeenCalledTimes(1);
    });

    test('a stale sold-out report is unknown and a fresh restock reopens a pending request', async () => {
        for (const restock of [false, true]) {
            const request = saved(await ask());
            expect((await mark(north, 'PETROL', false)).status).toBe(200);
            expect((await acknowledge(request)).body.code).toBe('GRADE_FINISHED');
            if (restock) {
                expect((await mark(north, 'PETROL', true)).status).toBe(200);
            } else {
                await w.db.fuelBoardEntry.update({
                    where: { locationId_grade: { locationId: north.id, grade: 'PETROL' } },
                    data: { saidAt: new Date(Date.now() - 13 * 3600000) },
                });
            }
            expect(saved(await acknowledge(request)).status).toBe('ACKNOWLEDGED');
        }
        expect(notifyCustomer).toHaveBeenCalledTimes(2);
    });

    test('a paused or inactive station cannot acknowledge an existing request', async () => {
        const request = saved(await ask());
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: true } });
        expect((await acknowledge(request)).status).toBe(404);
        await w.db.businessProfile.update({ where: { id: biz.id }, data: { isPausedByOwner: false } });
        await w.db.businessLocation.update({ where: { id: north.id }, data: { isActive: false } });
        expect((await acknowledge(request)).status).toBe(404);
        expect((await acknowledge(request, owner, south)).status).toBe(404);
        expect(saved(await cancel(request)).status).toBe('CANCELLED');
        expect(notifyCustomer).not.toHaveBeenCalled();
    });

    test('concurrent same-attendant confirmations and later sold-out replays return one receipt and one notice', async () => {
        const { person } = await attendant(north);
        const request = saved(await ask());
        const [first, second] = await Promise.all([acknowledge(request, person), acknowledge(request, person)]);
        const receipt = saved(first);
        expect(saved(second)).toEqual(receipt);
        expect(receipt.status).toBe('ACKNOWLEDGED');
        expect((await mark(north, 'PETROL', false)).status).toBe(200);
        expect(saved(await acknowledge(request, person))).toEqual(receipt);
        expect((await acknowledge(request, owner)).body.code).toBe('REQUEST_CHANGED');
        expect(notifyCustomer).toHaveBeenCalledTimes(1);
    });

    test('every accepted fuel grade preserves the exact upper amount boundary', async () => {
        for (const grade of ['PETROL', 'PREMIUM', 'DIESEL', 'LPG']) {
            expect((await mark(north, grade, true)).status).toBe(200);
            const request = saved(await ask(terms({ grade, amountGhs: '999999.99' })));
            expect(request).toMatchObject({ grade, amountGhs: '999999.99' });
            expect(saved(await cancel(request)).status).toBe('CANCELLED');
        }
        const fifth = terms();
        const savedFifth = saved(await ask(fifth));
        saved(await cancel(savedFifth));
        expect((await ask()).status).toBe(429);
        expect(saved(await ask(fifth))).toMatchObject({ id: savedFifth.id, status: 'CANCELLED' });
        expect(notifyStaff).toHaveBeenCalledTimes(5);
        expect(await count()).toBe(5);
    });
});
