/**
 * Azaman numbers that are given by hand, on real PostgreSQL: a new account never
 * gets one by chance, one is given once and recorded, two at the same moment
 * give it to one person, and it never goes to somebody else afterwards.
 */
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { isKept, idOf, listSpecial, giveSpecial } = require('../services/identity/specialNumbers');
const { IdentityService } = require('../services/identity/identity.service');

test('what is kept back: the first ones and the easy ones', () => {
    for (const n of [0, 1, 2, 500, 9999, 111111111, 999999999, 123456789, 12345678, 987654321, 7000000, 100000000]) expect([n, isKept(n)]).toEqual([n, true]);
    for (const n of [10000, 10001, 123456780, 351000692, 111111112, 7000001]) expect([n, isKept(n)]).toEqual([n, false]);
});

test('a new account draws again when it draws one that is kept', () => {
    const draws = [7, 999999999, 500000000, 482719365];
    const spy = jest.spyOn(crypto, 'randomInt').mockImplementation(() => draws.shift());
    try { expect(new IdentityService({})._randomAzamanId()).toBe('AZM-482719365'); } finally { spy.mockRestore(); }
    expect(draws).toHaveLength(0);
});

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[special-numbers] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

run('giving one (real PostgreSQL)', () => {
    const TAG = 'specialnumber';
    // High in the kept part, away from what another suite may use.
    const [A, B] = ['9871', '9872'];
    let db; let seq = 0; let admin;
    const person = () => {
        seq += 1;
        const tag = `${TAG}-${seq}-${Date.now()}`;
        return db.user.create({ data: { username: tag, email: `${tag}@t.test`, password: 'x', azamanId: idOf(600100000 + Math.floor(Math.random() * 1e6) * 100 + seq) } });
    };
    const clean = async () => {
        const ids = (await db.user.findMany({ where: { username: { startsWith: TAG } }, select: { id: true } })).map((u) => u.id);
        await db.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { targetId: { in: ids.map(String) } }] } });
        await db.user.deleteMany({ where: { id: { in: ids } } });
    };
    beforeAll(() => { db = new PrismaClient(); });
    beforeEach(async () => { await clean(); admin = await person(); });
    afterAll(async () => { await clean(); await db.$disconnect(); });
    const give = (to, number) => giveSpecial(db, { actor: admin, ipAddress: '1.1.1.1', email: to.email, number });
    const numberOf = async (u) => (await db.user.findUnique({ where: { id: u.id } })).azamanId;

    test('given once, recorded, and shown with the next free one', async () => {
        const ama = await person();
        expect(await give(ama, A)).toMatchObject({ given: true, person: { id: ama.id, azamanId: 'AZM-000009871' } });
        expect(await give(ama, `AZM-00000${A}`)).toMatchObject({ given: false });
        expect(await numberOf(ama)).toBe('AZM-000009871');
        const rows = await db.auditLog.findMany({ where: { targetId: String(ama.id), action: 'GIVE_SPECIAL_NUMBER' } });
        expect(rows.map((r) => [r.actorId, r.metadata.from, r.metadata.to])).toEqual([[admin.id, ama.azamanId, 'AZM-000009871']]);
        const list = await listSpecial(db);
        expect(list.people.map((p) => p.azamanId)).toContain('AZM-000009871');
        expect(list.next).toMatch(/^AZM-00000\d{4}$/);
    });

    test('two at the same moment: one has it, the other keeps their own', async () => {
        const [ama, yaw] = [await person(), await person()];
        const answers = await Promise.allSettled([give(ama, A), give(yaw, A)]);
        expect(answers.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected']);
        expect(answers.find((a) => a.status === 'rejected').reason).toMatchObject({ status: 409 });
        const now = [await numberOf(ama), await numberOf(yaw)];
        expect(now.filter((n) => n === 'AZM-000009871')).toHaveLength(1);
        expect(now.filter((n) => n === ama.azamanId || n === yaw.azamanId)).toHaveLength(1);
    });

    test('one that somebody had never goes to another person, but may come back to them', async () => {
        const [ama, yaw] = [await person(), await person()];
        await give(ama, A);
        await give(ama, B);
        await expect(give(yaw, A)).rejects.toMatchObject({ code: 'NUMBER_USED_BEFORE' });
        expect(await give(ama, A)).toMatchObject({ given: true });
    });

    test("Azaman's own number, an ordinary one and nonsense are refused", async () => {
        const ama = await person();
        for (const n of ['1', '0', '482719365', '', 'seven', '-5', '1.5', '0000000007', null]) {
            await expect(give(ama, n)).rejects.toMatchObject({ code: 'NOT_A_SPECIAL_NUMBER' });
        }
        expect(await numberOf(ama)).toBe(ama.azamanId);
    });
});
