/**
 * Shifts, cover and time off on real PostgreSQL through the real router: a
 * manager's corrections, giving a shift to somebody else, days off, taking a
 * request back, one count for the phone and the tablet, and who is told.
 */
const { peopleWorld } = require('./helpers/peopleWorld');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[shifts-and-leave] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;
const HOUR = 36e5;
const ago = (hours) => new Date(Date.now() - hours * HOUR);
const inHours = (hours) => new Date(Date.now() + hours * HOUR);

run('shifts, cover and time off (real PostgreSQL)', () => {
    const w = peopleWorld('shiftleave');
    beforeAll(w.start);
    beforeEach(w.clean);
    afterAll(w.stop);

    const shiftOf = (id) => w.db.shift.findUnique({ where: { id } });
    const rowOf = (person) => w.db.businessEmployee.findUnique({ where: { id: person.row.id } });
    const titles = (person) => w.toldTo(person).map((n) => n.title);

    describe('a manager corrects a shift', () => {
        test('ends one somebody forgot, with the real time and the reason written down', async () => {
            const { biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const ama = await w.staff(biz, 'WAITER');
            const shift = await w.shift(biz, ama, -10, -2, { status: 'CLOCKED_IN', clockInTime: ago(10), breakMinutes: 60 });
            const end = (body) => w.call(esi, 'post', `/shifts/${shift.id}/clock-out`, body);

            expect((await end({ at: ago(2) })).body.code).toBe('REASON_REQUIRED');
            expect((await end({ at: inHours(1), reason: 'Forgot' })).body.code).toBe('INVALID_TIME');
            expect((await end({ at: ago(11), reason: 'Forgot' })).body.code).toBe('INVALID_TIME');
            expect((await end({ at: ago(2), reason: 'Forgot to clock out' })).status).toBe(200);
            expect(await shiftOf(shift.id)).toMatchObject({ status: 'CLOCKED_OUT', actualMinutes: 480 });
            expect(Number((await rowOf(ama)).totalHours)).toBe(7);
            const [record] = await w.recordsOf(biz, 'SHIFT_CLOCKED_OUT_FOR');
            expect(record).toMatchObject({ actorId: esi.user.id, metadata: { name: ama.user.username, reason: 'Forgot to clock out' } });
        });

        test('never their own shift, and never without the right', async () => {
            const { biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const kofi = await w.staff(biz, 'WAITER');
            const own = await w.shift(biz, esi, -10, -2, { status: 'CLOCKED_IN', clockInTime: ago(10) });
            const missed = await w.shift(biz, esi, -30, -22);
            expect((await w.call(esi, 'post', `/shifts/${own.id}/clock-out`, { at: ago(1), reason: 'x' })).body.code).toBe('SELF_ACTION_FORBIDDEN');
            expect((await w.call(esi, 'post', `/shifts/${missed.id}/no-show`, {})).body.code).toBe('SELF_ACTION_FORBIDDEN');
            expect((await w.call(kofi, 'post', `/shifts/${own.id}/clock-out`, {})).status).toBe(403);
            expect((await shiftOf(own.id)).status).toBe('CLOCKED_IN');
        });

        test('marks a colleague who did not come', async () => {
            const { biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const ama = await w.staff(biz, 'WAITER');
            const shift = await w.shift(biz, ama, -10, -2);
            expect((await w.call(esi, 'post', `/shifts/${shift.id}/no-show`, { reason: 'No call' })).status).toBe(200);
            expect((await rowOf(ama)).noShowCount).toBe(1);
            expect((await w.recordsOf(biz, 'SHIFT_NO_SHOW'))[0].metadata).toMatchObject({ name: ama.user.username, reason: 'No call' });
        });
    });

    describe('planning', () => {
        test('given, moved, handed to somebody else and taken away: each person is told once', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const times = { shiftDate: inHours(24), startTime: inHours(24), endTime: inHours(30) };
            const { shift } = (await w.call(owner, 'post', '/shifts', { employeeId: ama.row.id, ...times })).body;
            await w.call(owner, 'patch', `/shifts/${shift.id}`, { notes: 'Bring the keys' });
            expect(titles(ama)).toEqual(['You have a new shift']);
            await w.call(owner, 'patch', `/shifts/${shift.id}`, { endTime: inHours(31) });
            const given = await w.call(owner, 'patch', `/shifts/${shift.id}`, { employeeId: kofi.row.id });
            expect(given.body.shift).toMatchObject({ employeeId: kofi.row.id, userId: kofi.user.id });
            await w.call(owner, 'delete', `/shifts/${shift.id}`);
            expect(titles(ama)).toEqual(['You have a new shift', 'Your shift moved', 'A shift was taken off']);
            expect(titles(kofi)).toEqual(['You have a new shift', 'A shift was taken off']);
            for (const notice of w.notices) expect(notice.body).not.toMatch(/undefined|null|Invalid/);
        });

        test('a shift goes only to somebody working here who is free', async () => {
            const { owner, biz } = await w.business();
            const other = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const paused = await w.staff(biz, 'WAITER', { status: 'SUSPENDED' });
            const busy = await w.staff(biz, 'WAITER');
            const theirs = await w.staff(other.biz, 'WAITER');
            await w.shift(biz, busy, 25, 28);
            const shift = await w.shift(biz, ama, 24, 32);
            const give = (person) => w.call(owner, 'patch', `/shifts/${shift.id}`, { employeeId: person.row.id });
            expect((await give(theirs)).body.code).toBe('PERSON_NOT_FOUND');
            expect((await give(paused)).body.code).toBe('PERSON_NOT_ACTIVE');
            expect((await give(busy)).status).toBeGreaterThanOrEqual(400);
            expect((await shiftOf(shift.id)).employeeId).toBe(ama.row.id);
        });

        test('nobody is planned in on a day off, and the end is after the start', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            await w.db.timeOffRequest.create({
                data: { businessProfileId: biz.id, employeeId: ama.row.id, userId: ama.user.id, type: 'VACATION', status: 'APPROVED', startDate: new Date('2031-03-03'), endDate: new Date('2031-03-05') },
            });
            const plan = (from, to) => w.call(owner, 'post', '/shifts', { employeeId: ama.row.id, shiftDate: from, startTime: from, endTime: to });
            expect((await plan('2031-03-05T08:00:00Z', '2031-03-05T16:00:00Z')).body.code).toBe('ON_LEAVE');
            expect((await plan('2031-03-02T20:00:00Z', '2031-03-03T04:00:00Z')).body.code).toBe('ON_LEAVE');
            expect((await plan('2031-03-07T16:00:00Z', '2031-03-07T08:00:00Z')).body.code).toBe('INVALID_TIME');
            const after = await plan('2031-03-06T08:00:00Z', '2031-03-06T16:00:00Z');
            expect(after.status).toBe(201);
            expect((await w.call(owner, 'patch', `/shifts/${after.body.shift.id}`, { startTime: '2031-03-05T08:00:00Z' })).body.code).toBe('ON_LEAVE');
        });

        test('two shifts of one day never overlap, whatever day each was filed under', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const plan = (from, to) => w.call(owner, 'post', '/shifts', { employeeId: ama.row.id, shiftDate: from, startTime: from, endTime: to });
            expect((await plan('2031-03-06T08:00:00Z', '2031-03-06T16:00:00Z')).status).toBe(201);
            const second = await plan('2031-03-06T12:00:00Z', '2031-03-06T18:00:00Z');
            expect([second.status, second.body.code]).toEqual([409, 'SHIFT_OVERLAP']);
            expect((await plan('2031-03-06T16:00:00Z', '2031-03-06T20:00:00Z')).status).toBe(201);
        });

        test('a week at once: what cannot be is named, the rest is made, and each person is told once', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const gone = await w.staff(biz, 'WAITER', { status: 'TERMINATED' });
            await w.db.timeOffRequest.create({
                data: { businessProfileId: biz.id, employeeId: ama.row.id, userId: ama.user.id, type: 'VACATION', status: 'APPROVED', startDate: new Date('2031-03-04'), endDate: new Date('2031-03-04') },
            });
            const one = (person, day, more = {}) => ({
                employeeId: person.row.id, date: `2031-03-0${day}T08:00:00Z`, startTime: `2031-03-0${day}T08:00:00Z`, endTime: `2031-03-0${day}T16:00:00Z`, ...more,
            });
            const week = [one(ama, 3, { breakMinutes: 45 }), one(ama, 4), one(ama, 5), one(kofi, 3), one(gone, 3)];
            const lay = (body) => w.call(owner, 'post', '/shifts/rotation', body);
            const laid = await lay({ rotationPattern: week, skipRefused: true });
            expect(laid.status).toBe(201);
            expect(laid.body.shifts).toHaveLength(3);
            expect(laid.body.shifts[0].breakMinutes).toBe(45);
            expect(laid.body.skipped.map((s) => [s.index, s.code])).toEqual([[1, 'ON_LEAVE'], [4, 'PERSON_NOT_ACTIVE']]);
            expect(titles(ama)).toEqual(['You have new shifts']);
            expect(titles(kofi)).toHaveLength(1);

            // The same week sent again makes nothing twice.
            const again = await lay({ rotationPattern: week, skipRefused: true });
            expect(again.body.shifts).toHaveLength(0);
            expect(again.body.skipped).toHaveLength(5);
            expect((await lay({ rotationPattern: [one(kofi, 3)] })).body.code).toBe('SHIFT_OVERLAP');
            expect((await lay({ rotationPattern: [] })).body.code).toBe('SHIFTS_REQUIRED');
            expect((await lay({})).body.code).toBe('SHIFTS_REQUIRED');
            expect((await lay({ rotationPattern: Array(201).fill(one(kofi, 6)) })).body.code).toBe('TOO_MANY_SHIFTS');
        });
    });

    describe('time off', () => {
        const ask = (person, from, to, over = {}) => w.call(person, 'post', '/employees/time-off', { type: 'PERSONAL', startDate: from, endDate: to, ...over });

        test('asked, answered and told; the reason stays private; planned shifts are counted', async () => {
            const { owner, biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const ama = await w.staff(biz, 'WAITER');
            await w.shift(biz, ama, 0, 0, { shiftDate: new Date('2031-05-02'), startTime: new Date('2031-05-02T08:00:00Z'), endTime: new Date('2031-05-02T16:00:00Z') });
            const { request } = (await ask(ama, '2031-05-01', '2031-05-02', { reason: 'Clinic visit' })).body;
            expect([titles(owner), titles(esi), titles(ama)]).toEqual([['Time off to answer'], ['Time off to answer'], []]);
            expect(JSON.stringify(w.notices)).not.toContain('Clinic');

            const answer = await w.call(esi, 'post', `/time-off/${request.id}/approve`, { managerNote: 'Rest well' });
            expect(answer.body).toMatchObject({ success: true, plannedShifts: 1, request: { status: 'APPROVED' } });
            expect(w.toldTo(ama)[0]).toMatchObject({ title: 'Your time off is approved', actionPayload: { opens: 'TIME_OFF' } });
            expect(JSON.stringify(await w.recordsOf(biz, 'TIME_OFF_APPROVED'))).not.toContain('Clinic');
        });

        test('days already asked for, wrong days and unknown kinds are refused', async () => {
            const { biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            expect((await ask(ama, '2031-05-01', '2031-05-03')).status).toBe(201);
            expect((await ask(ama, '2031-05-03', '2031-05-06')).body.code).toBe('TIME_OFF_OVERLAP');
            expect((await ask(ama, '2031-05-04', '2031-05-06')).status).toBe(201);
            expect((await ask(ama, '2031-06-04', '2031-06-01')).body.code).toBe('INVALID_DATES');
            expect((await ask(ama, undefined, '2031-06-01')).body.code).toBe('INVALID_DATES');
            expect((await ask(ama, '2031-06-01', '2031-06-01', { type: 'BIRTHDAY' })).body.code).toBe('INVALID_TYPE');
        });

        test('taken back by the person: waiting, or approved and not begun; never somebody else\'s', async () => {
            const { biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const take = (who, id) => w.call(who, 'delete', `/employees/time-off/${id}`);
            const make = (status, startDate) => w.db.timeOffRequest.create({
                data: { businessProfileId: biz.id, employeeId: ama.row.id, userId: ama.user.id, type: 'PERSONAL', status, startDate, endDate: inHours(100) },
            });
            const waiting = await make('PENDING', inHours(48));
            expect((await take(kofi, waiting.id)).body.code).toBe('TIME_OFF_NOT_FOUND');
            expect((await take(ama, waiting.id)).body.request.status).toBe('CANCELLED');
            expect((await take(ama, waiting.id)).status).toBe(200);
            expect((await take(ama, (await make('APPROVED', inHours(48))).id)).body.request.status).toBe('CANCELLED');
            expect((await take(ama, (await make('APPROVED', ago(5))).id)).body.code).toBe('TIME_OFF_CLOSED');
            expect((await take(ama, (await make('REJECTED', inHours(48))).id)).body.code).toBe('TIME_OFF_CLOSED');
            // The days are free to ask for again.
            expect((await ask(kofi, inHours(48), inHours(60))).status).toBe(201);
        });
    });

    describe('cover', () => {
        test('the asker hears an offer and the answer, and can take the request back', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const swapFor = async (hours) => {
                const shift = await w.shift(biz, ama, hours, hours + 4);
                return w.db.shiftSwap.create({ data: { businessProfileId: biz.id, requestingShiftId: shift.id, requestingEmployeeId: ama.row.id, requestingUserId: ama.user.id } });
            };
            const first = await swapFor(24);
            await w.call(kofi, 'post', `/shifts/swaps/${first.id}/claim`, {});
            expect(titles(ama)).toEqual(['Somebody can cover you']);
            expect((await w.call(kofi, 'delete', `/employees/shift-swaps/${first.id}`)).body.code).toBe('SWAP_NOT_FOUND');
            expect((await w.call(ama, 'delete', `/employees/shift-swaps/${first.id}`)).body.swap.status).toBe('CANCELLED');
            expect((await w.call(ama, 'delete', `/employees/shift-swaps/${first.id}`)).status).toBe(200);
            expect(titles(kofi)).toEqual(['Cover is no longer needed']);

            const second = await swapFor(48);
            await w.call(kofi, 'post', `/shifts/swaps/${second.id}/claim`, {});
            await w.call(owner, 'post', `/shifts/swaps/${second.id}/reject`, { managerNote: 'Too few that day' });
            expect(w.toldTo(ama).pop()).toMatchObject({ title: 'Your cover was not approved', actionPayload: { opens: 'SWAP' } });
            expect(w.toldTo(kofi).pop().title).toBe('The shift stays as it was');
            expect((await w.call(ama, 'delete', `/employees/shift-swaps/${second.id}`)).body.code).toBe('SWAP_CLOSED');
            expect((await w.recordsOf(biz, 'SHIFT_SWAP_REFUSED'))[0].metadata).toMatchObject({ name: ama.user.username, takenBy: kofi.user.username });
        });
    });

    describe('the tablet at the door', () => {
        test('counts hours, pay and lateness like the phone', async () => {
            const { owner, biz } = await w.business();
            const pay = { payrollType: 'HOURLY', hourlyRate: 2 };
            const ama = await w.staff(biz, 'WAITER', { ...pay, pinCode: require('bcryptjs').hashSync('5511', 4) });
            const kofi = await w.staff(biz, 'WAITER', pay);
            const [amas, kofis] = [await w.shift(biz, ama, -0.05, 8), await w.shift(biz, kofi, -0.05, 8)];
            const pin = await w.call(owner, 'post', '/kiosk/pin-auth', { pinCode: '5511', businessProfileId: biz.id });
            const kiosk = (path) => w.call(owner, 'post', path, { employeeId: ama.row.id, kioskToken: pin.body.kioskToken });
            const started = await kiosk('/kiosk/clock-in');
            expect([started.status, started.body.shift.id]).toEqual([200, amas.id]);
            await w.call(kofi, 'post', `/employees/shifts/${kofis.id}/clock-in`);
            // One shift at a time, on the tablet too.
            await w.shift(biz, ama, 0, 4);
            const again = await kiosk('/kiosk/clock-in');
            expect([again.body.shift.id, again.body.message]).toEqual([amas.id, expect.stringMatching(/^Already clocked in/)]);
            // Three minutes after the start is on time, for both.
            expect([(await shiftOf(amas.id)).isLate, (await shiftOf(kofis.id)).isLate]).toEqual([false, false]);

            await w.db.shift.updateMany({ where: { businessProfileId: biz.id }, data: { clockInTime: ago(5), breakMinutes: 60 } });
            expect((await kiosk('/kiosk/clock-out')).status).toBe(200);
            await w.call(kofi, 'post', `/employees/shifts/${kofis.id}/clock-out`);
            for (const person of [ama, kofi]) {
                const row = await rowOf(person);
                expect([row.totalShifts, Number(row.totalHours), Number(row.accruedWages), row.lateCount]).toEqual([1, 4, 8, 0]);
            }
        });
    });
});
