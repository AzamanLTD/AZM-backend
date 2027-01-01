// =============================================================================
// GET /api/handles/check and POST /api/handles/hold (14 Dec 2026).
// No dates or weekdays: the clock is passed in.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { makeFakePrisma, schemaFields, writtenKeys } = require('../test-support/onboarding-fake-prisma');
const handles = require('../services/onboarding/handleService');
const policy = require('../services/onboarding/handlePolicy');
const controller = require('../controllers/handleController');

const T0 = new Date('2026-01-01T10:00:00Z');
const minutes = (n) => new Date(T0.getTime() + n * 60 * 1000);
const DEVICE_A = 'device_AAAAAAAAAAAAAAAA';
const DEVICE_B = 'device_BBBBBBBBBBBBBBBB';

const call = async (fn, { query = {}, body = {}, prisma }) => {
    const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await fn({ query, body, app: { get: () => prisma } }, res);
    return res;
};

describe('handle rules', () => {
    test.each([
        ['kofi', true], ['Kofi_01', true], ['a_b', true],
        ['ab', false], ['x'.repeat(31), false], ['kofi.mensah', false], ['kofi mensah', false], ['kofi!', false], ['', false],
        ['admin', false], ['Admin', false], ['AZAMAN', false], ['az_aman', false], ['Eat', false],
    ])('%s -> ok=%s', (raw, ok) => {
        expect(policy.validateHandle(raw).ok).toBe(ok);
    });
    test('reasons are specific', () => {
        expect(policy.validateHandle('ab').reason).toBe('TOO_SHORT');
        expect(policy.validateHandle('x'.repeat(31)).reason).toBe('TOO_LONG');
        expect(policy.validateHandle('kofi.mensah').reason).toBe('BAD_CHARACTERS');
        expect(policy.validateHandle('support').reason).toBe('RESERVED');
    });
});

describe('new choices and older identities', () => {
    const automatic = 'member_0123456789ab';

    test.each([
        ['Kofi', 'TOO_SHORT'], ['_kofi', 'BAD_CHARACTERS'], ['9kofi', 'BAD_CHARACTERS'],
        ['a'.repeat(25), 'TOO_LONG'], [automatic, 'RESERVED'], [automatic.toUpperCase(), 'RESERVED'],
        ['developer', 'RESERVED'], ['de_vel_oper7', 'RESERVED'], ['d3v3l0per', 'RESERVED'],
        ['dev_12', 'RESERVED'], ['ama_dev', 'RESERVED'], ['kofi_official', 'RESERVED'],
    ])('a fresh %s is refused consistently', async (raw, reason) => {
        const prisma = makeFakePrisma({ users: [{ id: 1, username: automatic }] });
        expect(await handles.checkHandle(prisma, raw)).toMatchObject({ status: 'INVALID', reason });
        expect(await handles.holdHandle(prisma, raw, DEVICE_A)).toMatchObject({ held: false, reason });
        expect(await handles.chooseHandle(prisma, 1, raw)).toMatchObject({ ok: false, status: 400 });
        expect(prisma._writes).toEqual([]);
    });

    test.each(['Kofi9', 'A' + 'a'.repeat(23), 'Devon_7'])('a new %s becomes a canonical username', async (raw) => {
        const prisma = makeFakePrisma({ users: [{ id: 1, username: automatic }] });
        const handle = raw.toLowerCase();
        expect(await handles.chooseHandle(prisma, 1, raw)).toEqual({ ok: true, handle });
        expect(prisma._db.users[0].username).toBe(handle);
        prisma.pastUsername.findFirst = async () => ({ leftAt: T0 });
        expect(await handles.chooseHandle(prisma, 1, raw, { now: minutes(1) })).toEqual({ ok: true, handle });
        expect(await handles.chooseHandle(prisma, 1, 'other_name', { now: minutes(1) }))
            .toMatchObject({ code: 'HANDLE_CHANGED_LATELY' });
        expect(prisma._writes).toHaveLength(1);
    });

    test('an older short name cannot be issued again after its protection expires', async () => {
        const prisma = makeFakePrisma({ pastNames: [{ nameKey: 'kojo', userId: 7, leftAt: T0 }] });
        const after = days => ({ exceptFor: 7, now: minutes(days * 24 * 60) });
        expect((await handles.checkHandle(prisma, 'kojo', after(31))).status).toBe('AVAILABLE');
        expect((await handles.checkHandle(prisma, 'kojo', after(181))).status).toBe('INVALID');
        expect((await handles.checkHandle(prisma, 'kojo', { now: minutes(1) })).status).toBe('TAKEN');
    });

    test('old invite syntax stays intact and suggestions meet the new limits', () => {
        for (const old of ['Yaw', '1234', '_Kofi', 'a'.repeat(30)]) {
            expect(policy.validateHandle(old).ok).toBe(true);
            expect(policy.validateNewHandle(old).ok).toBe(false);
            for (const suggestion of policy.suggestionCandidates(old)) {
                expect(policy.validateNewHandle(suggestion).ok).toBe(true);
            }
        }
    });
});

describe('GET /handles/check', () => {
    test('a free name is available and echoes the text that was checked', async () => {
        const prisma = makeFakePrisma();
        const res = await call(controller.checkHandle, { query: { handle: ' Kofi99 ' }, prisma });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({ success: true, handle: 'Kofi99', available: true, status: 'AVAILABLE', suggestions: [] });
    });

    test('uniqueness ignores letter case', async () => {
        const prisma = makeFakePrisma({ users: [{ username: 'KofiMensah', email: 'k@x.test' }] });
        const res = await call(controller.checkHandle, { query: { handle: 'kofimensah' }, prisma });
        expect(res.body.available).toBe(false);
        expect(res.body.status).toBe('TAKEN');
        expect(res.body.suggestions.length).toBeGreaterThan(0);
        expect(res.body.suggestions.length).toBeLessThanOrEqual(3);
    });

    test('suggestions are free names, never an existing one', async () => {
        const prisma = makeFakePrisma({ users: [{ username: 'kofi' }, { username: 'kofi_gh' }] });
        const res = await call(controller.checkHandle, { query: { handle: 'kofi' }, prisma });
        const lower = res.body.suggestions.map((s) => s.toLowerCase());
        expect(lower).not.toContain('kofi_gh');
        expect(lower).not.toContain('kofi');
    });

    test('a bad name is INVALID with a reason, not an error', async () => {
        const res = await call(controller.checkHandle, { query: { handle: 'kofi.mensah' }, prisma: makeFakePrisma() });
        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ available: false, status: 'INVALID', reason: 'BAD_CHARACTERS' });
    });

    test('no handle sent is INVALID', async () => {
        const res = await call(controller.checkHandle, { query: {}, prisma: makeFakePrisma() });
        expect(res.body).toMatchObject({ available: false, status: 'INVALID', reason: 'HANDLE_REQUIRED' });
    });

    test('the answer says nothing else about anyone: a name an account owns and a name someone holds read the same', async () => {
        const owned = makeFakePrisma({ users: [{ username: 'ama_k', email: 'secret@x.test', id: 7 }] });
        const held = makeFakePrisma();
        await handles.holdHandle(held, 'ama_k', DEVICE_A, { now: new Date() });
        const a = await call(controller.checkHandle, { query: { handle: 'ama_k' }, prisma: owned });
        const b = await call(controller.checkHandle, { query: { handle: 'ama_k' }, prisma: held });
        const strip = (r) => ({ ...r.body, suggestions: undefined });
        expect(strip(a)).toEqual(strip(b));
        expect(Object.keys(a.body).sort()).toEqual(['available', 'handle', 'status', 'success', 'suggestions']);
        expect(JSON.stringify(a.body)).not.toMatch(/secret|"id"|device/);
    });
});

describe('POST /handles/hold', () => {
    test('holds a free name for ten minutes and says when it ends', async () => {
        const prisma = makeFakePrisma();
        const r = await handles.holdHandle(prisma, 'Kofi9', DEVICE_A, { now: T0 });
        expect(r.held).toBe(true);
        expect(r.expiresAt).toEqual(minutes(10));
        expect(r.holdId).toEqual(expect.any(String));
        expect(prisma._db.holds[0]).toMatchObject({ handle: 'Kofi9', handleKey: 'kofi9', deviceId: DEVICE_A });
    });

    test('the route answers 201 with the hold, server-confirmed', async () => {
        const prisma = makeFakePrisma();
        const res = await call(controller.holdHandle, { body: { handle: 'Kofi9', deviceId: DEVICE_A }, prisma });
        expect(res.statusCode).toBe(201);
        expect(res.body).toMatchObject({ success: true, held: true, handle: 'Kofi9', holdSeconds: 600 });
        expect(typeof res.body.holdId).toBe('string');
        expect(typeof res.body.expiresAt).toBe('string');
    });

    test('another device cannot hold a name that is held, in any letter case', async () => {
        const prisma = makeFakePrisma();
        await handles.holdHandle(prisma, 'Kofi9', DEVICE_A, { now: T0 });
        const r = await handles.holdHandle(prisma, 'KOFI9', DEVICE_B, { now: minutes(5) });
        expect(r).toMatchObject({ held: false, code: 'HANDLE_TAKEN' });
        // The route reads the live clock, so hold again from "now" for it.
        prisma._db.holds = [];
        await handles.holdHandle(prisma, 'Kofi9', DEVICE_A, { now: new Date() });
        const res = await call(controller.holdHandle, { body: { handle: 'KOFI9', deviceId: DEVICE_B }, prisma });
        expect(res.statusCode).toBe(409);
        expect(res.body).toMatchObject({ held: false, code: 'HANDLE_TAKEN' });
    });

    test('after ten minutes the name is free again for someone else', async () => {
        const prisma = makeFakePrisma();
        await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: T0 });
        expect((await handles.checkHandle(prisma, 'kofi9', { now: minutes(9) })).status).toBe('TAKEN');
        expect((await handles.checkHandle(prisma, 'kofi9', { now: minutes(10) })).status).toBe('AVAILABLE');
        const r = await handles.holdHandle(prisma, 'kofi9', DEVICE_B, { now: minutes(11) });
        expect(r.held).toBe(true);
        expect(prisma._db.holds).toHaveLength(1);
        expect(prisma._db.holds[0].deviceId).toBe(DEVICE_B);
    });

    test('asking again for the same name does not stretch the hold', async () => {
        const prisma = makeFakePrisma();
        const first = await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: T0 });
        const again = await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: minutes(8) });
        expect(again.holdId).toBe(first.holdId);
        expect(again.expiresAt).toEqual(minutes(10));
    });

    test('one hold per device: choosing a new name lets go of the old one', async () => {
        const prisma = makeFakePrisma();
        await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: T0 });
        await handles.holdHandle(prisma, 'ama_k', DEVICE_A, { now: minutes(1) });
        expect(prisma._db.holds.map((h) => h.handleKey)).toEqual(['ama_k']);
        expect((await handles.checkHandle(prisma, 'kofi9', { now: minutes(2) })).status).toBe('AVAILABLE');
    });

    test('a name an account owns cannot be held', async () => {
        const prisma = makeFakePrisma({ users: [{ username: 'Ama_K' }] });
        const r = await handles.holdHandle(prisma, 'ama_k', DEVICE_A, { now: T0 });
        expect(r).toMatchObject({ held: false, code: 'HANDLE_TAKEN' });
        expect(prisma._db.holds).toHaveLength(0);
    });

    test('a lost race on the unique index reads as taken', async () => {
        const prisma = makeFakePrisma();
        const realFind = prisma.handleHold.findFirst;
        let first = true;
        prisma.handleHold.findFirst = async (args) => { if (first && args.where.handleKey) { first = false; return null; } return realFind(args); };
        await prisma.handleHold.create({ data: { id: 'x', handle: 'kofi9', handleKey: 'kofi9', deviceId: DEVICE_B, expiresAt: minutes(10) } });
        const r = await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: T0 });
        expect(r).toMatchObject({ held: false, code: 'HANDLE_TAKEN' });
    });

    test('a bad name or a bad device id is a 400 with a code', async () => {
        const prisma = makeFakePrisma();
        const bad = await call(controller.holdHandle, { body: { handle: 'a.b', deviceId: DEVICE_A }, prisma });
        expect(bad.statusCode).toBe(400);
        expect(bad.body).toMatchObject({ held: false, code: 'HANDLE_INVALID', reason: 'BAD_CHARACTERS' });
        const noDevice = await call(controller.holdHandle, { body: { handle: 'kofi9', deviceId: 'short' }, prisma });
        expect(noDevice.statusCode).toBe(400);
        expect(noDevice.body.code).toBe('DEVICE_INVALID');
        expect(prisma._db.holds).toHaveLength(0);
    });

    test('a hold only blocks other people at registration: the holder passes with the holdId', async () => {
        const prisma = makeFakePrisma();
        const r = await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: T0 });
        expect(await handles.holdBlocksHandle(prisma, 'KOFI9', r.holdId, { now: minutes(1) })).toBe(false);
        expect(await handles.holdBlocksHandle(prisma, 'KOFI9', 'other-id', { now: minutes(1) })).toBe(true);
        expect(await handles.holdBlocksHandle(prisma, 'KOFI9', null, { now: minutes(1) })).toBe(true);
        expect(await handles.holdBlocksHandle(prisma, 'KOFI9', null, { now: minutes(11) })).toBe(false);
    });
});

describe('written columns exist in schema.prisma', () => {
    test('HandleHold writes use real columns', async () => {
        const prisma = makeFakePrisma();
        await handles.holdHandle(prisma, 'kofi9', DEVICE_A, { now: T0 });
        const fields = schemaFields('HandleHold');
        for (const k of writtenKeys(prisma, 'HandleHold')) expect(fields.has(k)).toBe(true);
    });
});
