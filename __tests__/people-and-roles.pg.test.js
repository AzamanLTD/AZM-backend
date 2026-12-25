/**
 * Pausing, removing, changing and bringing back a person, on real PostgreSQL
 * through the real router: what stops with their access, who may do it to
 * whom, what is written down, and who is told.
 */
const { peopleWorld } = require('./helpers/peopleWorld');
const pairing = require('../services/devicePairingService');
const { ROOMS } = require('../src/sockets/liveChannels');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[people-and-roles] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('people and roles (real PostgreSQL)', () => {
    const w = peopleWorld('peopleroles');
    beforeAll(w.start);
    beforeEach(w.clean);
    afterAll(w.stop);

    const pair = (biz, portalUser, person) => w.db.devicePairing.create({
        data: {
            businessProfileId: biz.id, createdById: portalUser.id, staffUserId: person.user.id, label: 'Till', status: 'PAIRED',
            tokenHash: `peopleroles-${Math.random()}`, pairedAt: new Date(), expiresAt: new Date(), endsAt: new Date(Date.now() + 36e5),
        },
    });
    const rowOf = (person) => w.db.businessEmployee.findUnique({ where: { id: person.row.id } });
    const swapOf = (id) => w.db.shiftSwap.findUnique({ where: { id } });
    const titles = (person) => w.toldTo(person).map((n) => n.title);

    describe('what stops with a person\'s access', () => {
        test('a removed waiter: rooms left, phone ended, open shift closed, planned shifts open, requests closed', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const open = await w.shift(biz, ama, -3, 5, { status: 'CLOCKED_IN', clockInTime: new Date(Date.now() - 3 * 36e5), breakMinutes: 30 });
            await w.shift(biz, ama, 24, 32);
            const asked = await w.shift(biz, ama, 48, 56);
            const kofis = await w.shift(biz, kofi, 72, 80);
            const ownSwap = await w.db.shiftSwap.create({
                data: { businessProfileId: biz.id, requestingShiftId: asked.id, requestingEmployeeId: ama.row.id, requestingUserId: ama.user.id, reason: 'Exam' },
            });
            const offer = await w.db.shiftSwap.create({
                data: {
                    businessProfileId: biz.id, requestingShiftId: kofis.id, requestingEmployeeId: kofi.row.id, requestingUserId: kofi.user.id,
                    claimingEmployeeId: ama.row.id, claimingUserId: ama.user.id,
                },
            });
            const off = await w.db.timeOffRequest.create({
                data: { businessProfileId: biz.id, employeeId: ama.row.id, userId: ama.user.id, type: 'PERSONAL', startDate: new Date(), endDate: new Date() },
            });
            const phone = await pair(biz, owner, ama);
            const kitchen = w.socket(ama.user, [ROOMS.businessKitchen(biz.id), ROOMS.businessOrders(biz.id), ROOMS.menu(biz.id), 'order_x']);
            const kofisPhone = w.socket(kofi.user, [ROOMS.businessOrders(biz.id)]);

            const effect = await w.call(owner, 'get', `/employees/${ama.row.id}/effect?act=remove`);
            expect(effect.body.effect).toMatchObject({
                act: 'remove', name: ama.user.username, keepsShifts: false, futureShifts: 2, openShift: true, pairedPhones: 1, waitingTimeOff: 1, waitingSwaps: 1,
            });

            const out = await w.call(owner, 'delete', `/employees/${ama.row.id}`, { reason: 'Season over' });
            expect(out.body).toEqual({ success: true, openShifts: 2, closedShift: true, endedPhones: 1, closedRequests: 2, alreadyLeft: false });

            expect([...kitchen.rooms]).toEqual([`user_${ama.user.id}`, 'order_x']);
            expect(kofisPhone.rooms.has(ROOMS.businessOrders(biz.id))).toBe(true);
            await expect(pairing.relayScan(w.db, { userId: ama.user.id, id: phone.id, kind: 'BARCODE', value: '123' })).rejects.toMatchObject({ code: 'PAIRING_ENDED' });
            expect(w.emitted.filter((e) => e.event === 'device_ended').map((e) => e.room).sort()).toEqual([`user_${ama.user.id}`, `user_${owner.id}`].sort());

            const closed = await w.db.shift.findUnique({ where: { id: open.id } });
            expect(closed.status).toBe('CLOCKED_OUT');
            const row = await rowOf(ama);
            expect([row.status, row.totalShifts, Number(row.totalHours)]).toEqual(['TERMINATED', 1, 2.5]);
            expect((await swapOf(ownSwap.id)).status).toBe('CANCELLED');
            expect(await swapOf(offer.id)).toMatchObject({ status: 'PENDING', claimingEmployeeId: null, claimingUserId: null });
            expect((await w.db.timeOffRequest.findUnique({ where: { id: off.id } })).status).toBe('CANCELLED');
            expect(titles(kofi)).toEqual(['Your shift needs cover again']);
            expect(titles(ama)).toEqual(['You left the team']);
        });

        test('an open shift can be taken by a colleague and approved, and is no longer the leaver\'s', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const shift = await w.shift(biz, ama, 24, 32);
            await w.call(owner, 'delete', `/employees/${ama.row.id}`);

            expect((await w.call(owner, 'get', '/shifts')).body.shifts.map((s) => s.isOpen)).toEqual([true]);
            const { swaps } = (await w.call(kofi, 'get', '/employees/shifts/open')).body;
            expect(swaps).toHaveLength(1);
            expect((await w.call(kofi, 'post', `/shifts/swaps/${swaps[0].id}/claim`, {})).status).toBe(200);
            expect(w.toldTo(owner).map((n) => [n.title, n.actionPayload.opens])).toEqual([['A shift change to answer', 'SWAP']]);
            expect((await w.call(owner, 'post', `/shifts/swaps/${swaps[0].id}/approve`, {})).status).toBe(200);
            expect(await w.db.shift.findUnique({ where: { id: shift.id } })).toMatchObject({ employeeId: kofi.row.id, userId: kofi.user.id });
            expect(titles(kofi)).toEqual(['The shift is yours']);
            expect(titles(ama)).toEqual(['You left the team']);
        });

        test('cover a colleague already agreed to stays for the manager to approve', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const shift = await w.shift(biz, ama, 24, 32);
            const swap = await w.db.shiftSwap.create({
                data: {
                    businessProfileId: biz.id, requestingShiftId: shift.id, requestingEmployeeId: ama.row.id, requestingUserId: ama.user.id,
                    claimingEmployeeId: kofi.row.id, claimingUserId: kofi.user.id,
                },
            });
            await w.call(owner, 'delete', `/employees/${ama.row.id}`);
            expect((await w.db.shiftSwap.findMany({ where: { businessProfileId: biz.id } })).map((s) => [s.id, s.status])).toEqual([[swap.id, 'PENDING']]);
            expect((await w.call(owner, 'post', `/shifts/swaps/${swap.id}/approve`, {})).status).toBe(200);
        });

        test('a pause ends the phone and the open shift, and keeps planned shifts', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            await w.shift(biz, ama, -1, 5, { status: 'LATE', clockInTime: new Date(Date.now() - 36e5) });
            const later = await w.shift(biz, ama, 24, 32);
            await pair(biz, owner, ama);
            const phone = w.socket(ama.user, [ROOMS.businessKitchen(biz.id)]);

            const out = await w.call(owner, 'patch', `/employees/${ama.row.id}/status`, { status: 'SUSPENDED', reason: 'Till was short' });
            expect(out.body).toMatchObject({ success: true, closedShift: true, endedPhones: 1, employee: { status: 'SUSPENDED' } });
            expect(phone.rooms.size).toBe(1);
            expect((await w.db.shift.findUnique({ where: { id: later.id } })).status).toBe('SCHEDULED');
            expect(await w.db.shiftSwap.count({ where: { businessProfileId: biz.id } })).toBe(0);

            await w.call(owner, 'patch', `/employees/${ama.row.id}/status`, { status: 'SUSPENDED' });
            await w.call(owner, 'patch', `/employees/${ama.row.id}/status`, { status: 'ACTIVE' });
            const records = await w.recordsOf(biz, 'EMPLOYEE_STATUS_CHANGED');
            expect(records.map((r) => [r.metadata.name, r.metadata.before.status, r.metadata.after.status])).toEqual([
                [ama.user.username, 'ACTIVE', 'SUSPENDED'], [ama.user.username, 'SUSPENDED', 'ACTIVE'],
            ]);
            expect(records[0].metadata.reason).toBe('Till was short');
            expect(titles(ama)).toEqual(['Your work is paused', 'You can work again']);
        });

        test('a right taken away: only the rooms it opened are left; a guest at the table stays', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const place = await w.db.businessLocation.create({
                data: { businessProfileId: biz.id, label: 'Osu', address: 'x', city: 'Accra', phoneNumber: '1', latitude: 5.6, longitude: -0.1 },
            });
            const tab = await w.db.dineInTab.create({ data: { businessProfileId: biz.id, locationId: place.id, customerId: ama.user.id } });
            const phone = w.socket(ama.user, [ROOMS.businessKitchen(biz.id), ROOMS.branchKitchen(biz.id, place.id), ROOMS.businessOrders(biz.id), ROOMS.tab(tab.id)]);
            await pair(biz, owner, ama);
            const paired = () => w.db.devicePairing.count({ where: { businessProfileId: biz.id, status: 'PAIRED' } });

            // Something added: nothing ends.
            await w.call(owner, 'post', `/employees/${ama.row.id}/permissions`, { permissions: [...ama.row.permissions, 'invoices.view'] });
            expect(phone.rooms.size).toBe(5);
            expect(await paired()).toBe(1);

            const left = await w.call(owner, 'post', `/employees/${ama.row.id}/permissions`, { permissions: ['shifts.view', 'orders.view'] });
            expect(left.status).toBe(200);
            expect([...phone.rooms].sort()).toEqual([`user_${ama.user.id}`, ROOMS.businessOrders(biz.id), ROOMS.tab(tab.id)].sort());
            expect(await paired()).toBe(0);
        });

        test('removing twice changes nothing the second time', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            await w.shift(biz, ama, 24, 32);
            await w.call(owner, 'delete', `/employees/${ama.row.id}`);
            const second = await w.call(owner, 'delete', `/employees/${ama.row.id}`);
            expect([second.status, second.body.alreadyLeft]).toEqual([200, true]);
            expect(await w.recordsOf(biz, 'EMPLOYEE_TERMINATED')).toHaveLength(1);
            expect(w.toldTo(ama)).toHaveLength(1);
            expect(await w.db.shiftSwap.count({ where: { businessProfileId: biz.id } })).toBe(1);
        });
    });

    describe('who may do it to whom', () => {
        test('only the owner manages somebody who manages people', async () => {
            const { owner, biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const yaw = await w.staff(biz, 'MANAGER');
            const ama = await w.staff(biz, 'WAITER');
            const acts = [
                ['patch', `/employees/${yaw.row.id}/status`, { status: 'SUSPENDED' }],
                ['delete', `/employees/${yaw.row.id}`, {}],
                ['patch', `/employees/${yaw.row.id}/role`, { role: 'WAITER' }],
                ['post', `/employees/${yaw.row.id}/permissions`, { permissions: [] }],
                ['patch', `/employees/${yaw.row.id}`, { title: 'x' }],
                ['post', `/employees/${yaw.row.id}/set-pin`, { pinCode: '1234' }],
                ['get', `/employees/${yaw.row.id}/effect?act=pause`],
            ];
            for (const act of acts) {
                const out = await w.call(esi, ...act);
                expect([act[0], act[1], out.status, out.body.code]).toEqual([act[0], act[1], 403, 'OWNER_ONLY']);
            }
            expect(await rowOf(yaw)).toMatchObject({ status: 'ACTIVE', role: 'MANAGER', title: null, pinCode: null });
            expect((await w.call(esi, 'patch', `/employees/${ama.row.id}/status`, { status: 'SUSPENDED' })).status).toBe(200);
            expect((await w.call(owner, 'patch', `/employees/${yaw.row.id}/status`, { status: 'SUSPENDED' })).status).toBe(200);
        });

        test('a person of another business answers like one who does not exist', async () => {
            const { owner } = await w.business();
            const other = await w.business();
            const theirs = await w.staff(other.biz, 'WAITER');
            for (const id of [theirs.row.id, 'nobody']) {
                for (const [method, path, body] of [
                    ['delete', `/employees/${id}`], ['patch', `/employees/${id}/status`, { status: 'SUSPENDED' }], ['patch', `/employees/${id}/role`, { role: 'STAFF' }],
                    ['post', `/employees/${id}/permissions`, { permissions: [] }], ['post', `/employees/${id}/return`, { role: 'STAFF' }],
                    ['get', `/employees/${id}/effect?act=remove`], ['patch', `/employees/${id}`, { title: 'x' }],
                    ['post', `/employees/${id}/set-pin`, { pinCode: '1234' }], ['delete', `/employees/${id}/pin`],
                ]) {
                    const out = await w.call(owner, method, path, body);
                    expect([method, path, out.status, out.body.code]).toEqual([method, path, 404, 'PERSON_NOT_FOUND']);
                }
            }
            expect((await rowOf(theirs)).status).toBe('ACTIVE');
        });

        test('a save over somebody else\'s newer one is refused', async () => {
            const { owner, biz } = await w.business();
            const ama = await w.staff(biz, 'WAITER');
            const read = (await w.call(owner, 'get', `/employees/${ama.row.id}`)).body.employee;
            expect(read.rightsVersion).toEqual(expect.any(String));
            const first = await w.call(owner, 'post', `/employees/${ama.row.id}/permissions`, { permissions: ['shifts.view'], rightsVersion: read.rightsVersion });
            expect(first.status).toBe(200);
            const late = await w.call(owner, 'post', `/employees/${ama.row.id}/permissions`, { permissions: read.permissions, rightsVersion: read.rightsVersion });
            expect([late.status, late.body.code]).toEqual([409, 'RIGHTS_CHANGED']);
            const role = await w.call(owner, 'patch', `/employees/${ama.row.id}/role`, { role: 'CHEF', rightsVersion: read.rightsVersion });
            expect(role.body.code).toBe('RIGHTS_CHANGED');
            expect((await rowOf(ama)).permissions).toEqual(['shifts.view']);
            // Without the version (older portals) it saves as before.
            expect((await w.call(owner, 'patch', `/employees/${ama.row.id}/role`, { role: 'CHEF' })).status).toBe(200);
        });
    });

    describe('bringing somebody back', () => {
        test('with a role and the same ceiling; hours and first day are kept', async () => {
            const { owner, biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const ama = await w.staff(biz, 'WAITER', { totalShifts: 7, hireDate: new Date('2026-01-05'), pinCode: 'hash' });
            const boss = await w.staff(biz, 'MANAGER');
            const kofi = await w.staff(biz, 'WAITER');
            const [mine, taken] = [await w.shift(biz, ama, 24, 32), await w.shift(biz, ama, 48, 56)];
            await w.call(owner, 'delete', `/employees/${ama.row.id}`);
            const swapFor = (shift) => w.db.shiftSwap.findFirst({ where: { requestingShiftId: shift.id } });
            await w.call(kofi, 'post', `/shifts/swaps/${(await swapFor(taken)).id}/claim`, {});
            await w.call(owner, 'delete', `/employees/${boss.row.id}`);

            const added = await w.call(owner, 'post', '/employees', { azmId: ama.user.username, role: 'WAITER' });
            expect([added.status, added.body.code]).toEqual([409, 'WORKED_HERE_BEFORE']);
            expect((await w.call(owner, 'patch', `/employees/${ama.row.id}/status`, { status: 'ACTIVE' })).body.code).toBe('PERSON_LEFT');
            expect((await w.call(owner, 'patch', `/employees/${ama.row.id}/role`, { role: 'CHEF' })).body.code).toBe('PERSON_LEFT');
            expect((await w.call(owner, 'post', `/employees/${ama.row.id}/permissions`, { permissions: [] })).body.code).toBe('PERSON_LEFT');

            expect((await w.call(esi, 'post', `/employees/${boss.row.id}/return`, { role: 'WAITER' })).body.code).toBe('OWNER_ONLY');
            const tooMuch = await w.call(esi, 'post', `/employees/${ama.row.id}/return`, { role: 'STAFF', permissions: ['finance.payouts.manage'] });
            expect(tooMuch.status).toBeGreaterThanOrEqual(400);
            expect((await rowOf(ama)).status).toBe('TERMINATED');
            const back = await w.call(esi, 'post', `/employees/${ama.row.id}/return`, { role: 'CASHIER' });
            expect(back.body.employee).toMatchObject({ status: 'ACTIVE', role: 'CASHIER', terminationDate: null, totalShifts: 7, hireDate: '2026-01-05T00:00:00.000Z' });
            expect((await rowOf(ama)).pinCode).toBeNull();
            // The shift nobody took is theirs again; the one a colleague offered to take still waits.
            expect(back.body.shiftsBack).toBe(1);
            expect([(await swapFor(mine)).status, (await swapFor(taken)).status]).toEqual(['CANCELLED', 'PENDING']);
            expect((await w.call(esi, 'post', `/employees/${ama.row.id}/return`, { role: 'CASHIER' })).body.code).toBe('STILL_HERE');
            const [record] = await w.recordsOf(biz, 'EMPLOYEE_RETURNED');
            expect(record.metadata).toMatchObject({ name: ama.user.username, before: { status: 'TERMINATED' }, after: { status: 'ACTIVE', role: 'CASHIER' } });
            expect(titles(ama)).toEqual(['You left the team', 'Welcome back']);
        });
    });

    describe('the record and the notices', () => {
        test('added, edited, role and rights: name, old and new, never the PIN, pay only for payroll staff', async () => {
            const { owner, biz } = await w.business();
            const auditor = await w.staff(biz, 'STAFF', { permissions: ['audit.view'] });
            const person = await w.user('ama');
            const added = (await w.call(owner, 'post', '/employees', { azmId: person.username, role: 'WAITER', title: 'Waiter' })).body.employee;
            await w.call(owner, 'patch', `/employees/${added.id}`, { title: 'Head waiter', payrollType: 'HOURLY' });
            await w.call(owner, 'patch', `/employees/${added.id}`, { title: 'Head waiter' });
            await w.call(owner, 'patch', `/employees/${added.id}/role`, { role: 'SUPERVISOR' });
            await w.call(owner, 'patch', `/employees/${added.id}/role`, { role: 'SUPERVISOR' });
            await w.call(owner, 'post', `/employees/${added.id}/permissions`, { permissions: ['shifts.view'] });
            await w.call(owner, 'post', `/employees/${added.id}/set-pin`, { pinCode: '4821' });

            const read = async (who) => (await w.call(who, 'get', `/audit-log?name=${person.username.toUpperCase()}`)).body.entries.reverse();
            const seen = await read(owner);
            expect(seen.map((e) => [e.action, e.metadata.name])).toEqual([
                ['EMPLOYEE_CREATED', person.username], ['EMPLOYEE_UPDATED', person.username], ['EMPLOYEE_ROLE_CHANGED', person.username],
                ['PERMISSION_CHANGED', person.username], ['KIOSK_PIN_SET', person.username],
            ]);
            expect(seen[1].metadata).toMatchObject({
                before: { title: 'Waiter' }, after: { title: 'Head waiter' }, pay: { before: { payrollType: 'SALARY' }, after: { payrollType: 'HOURLY' } },
            });
            expect(seen[2].metadata).toMatchObject({ before: { role: 'WAITER' }, after: { role: 'SUPERVISOR' } });
            expect(seen[3].metadata.after.permissions).toEqual(['shifts.view']);
            expect(JSON.stringify(seen)).not.toMatch(/4821|\$2[aby]\$/);
            expect(JSON.stringify(await read(auditor))).not.toContain('HOURLY');
            expect(w.toldTo(person).slice(0, 2).map((n) => [n.title, n.actionPayload.opens])).toEqual([['You have a new job', 'PERSON'], ['Your role changed', 'PERSON']]);
        });
    });

    describe('the clock-in PIN', () => {
        test('one in use here is refused without saying whose, and guessing is stopped', async () => {
            const { owner, biz } = await w.business();
            const esi = await w.staff(biz, 'MANAGER');
            const ama = await w.staff(biz, 'WAITER');
            const kofi = await w.staff(biz, 'WAITER');
            const pin = (who, person, pinCode) => w.call(who, 'post', `/employees/${person.row.id}/set-pin`, { pinCode });
            for (const bad of ['123', '12a4', null]) expect((await pin(owner, ama, bad)).body.code).toBe('INVALID_PIN');
            expect((await pin(owner, ama, '1111')).status).toBe(200);
            expect((await pin(owner, ama, '1111')).status).toBe(200); // their own again
            const used = await pin(esi, kofi, '1111');
            expect([used.status, used.body.code]).toEqual([409, 'PIN_NOT_FREE']);
            expect(used.body.message).not.toContain(ama.user.username);
            for (let i = 0; i < 4; i += 1) await pin(esi, kofi, '1111');
            expect((await pin(esi, kofi, '2222')).status).toBe(429);
            expect((await pin(owner, kofi, '2222')).status).toBe(200);
            // Free again once its holder has left.
            await w.call(owner, 'delete', `/employees/${ama.row.id}`);
            expect((await pin(owner, kofi, '1111')).status).toBe(200);
        });

        test('two people who already share one are not guessed between', async () => {
            const { owner, biz } = await w.business();
            const pinCode = require('bcryptjs').hashSync('7777', 4);
            const ama = await w.staff(biz, 'WAITER', { pinCode });
            await w.staff(biz, 'WAITER', { pinCode });
            const signIn = () => w.call(owner, 'post', '/kiosk/pin-auth', { pinCode: '7777', businessProfileId: biz.id });
            const out = await signIn();
            expect([out.status, out.body.code]).toEqual([409, 'PIN_SHARED']);
            await w.call(owner, 'delete', `/employees/${ama.row.id}/pin`);
            expect((await signIn()).status).toBe(200);
        });
    });
});
