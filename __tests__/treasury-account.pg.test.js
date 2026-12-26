/**
 * The common pot of Susu (real PostgreSQL): an account the server needs, that
 * nobody signs in to, nobody finds, and that holds no administrator power.
 */
const { PrismaClient } = require('@prisma/client');
const { ensureTreasuryWallet, settleTreasuryAccount } = require('../infra/seed-susu-foundation');

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const NAME = 'azaman-treasury';

run('the treasury account (real PostgreSQL)', () => {
    let db;
    let before;
    const read = () => db.user.findUnique({ where: { username: NAME }, select: { id: true, role: true, discoverable: true, availableBalance: true, azamanId: true } });

    beforeAll(async () => {
        db = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL } } });
        before = await read();
    });
    afterAll(async () => {
        if (!before) await db.user.deleteMany({ where: { username: NAME } });
        await db.$disconnect();
    });

    it('is made as an ordinary account that nobody finds, once', async () => {
        const first = await ensureTreasuryWallet(db);
        expect((await ensureTreasuryWallet(db)).id).toBe(first.id);
        await settleTreasuryAccount(db);
        expect(await read()).toMatchObject({ role: 'USER', discoverable: false });
    });

    it('loses the power an older release gave it, and nothing else changes', async () => {
        await db.user.update({ where: { username: NAME }, data: { role: 'ADMIN', discoverable: true } });
        const old = await read();
        expect(await settleTreasuryAccount(db)).toBe(1);
        expect(await read()).toEqual({ ...old, role: 'USER', discoverable: false });
        expect(await settleTreasuryAccount(db)).toBe(0);
    });
});
