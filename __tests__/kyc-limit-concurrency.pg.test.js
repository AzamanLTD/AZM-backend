/**
 * Limit-based KYC on real PostgreSQL: concurrent payments cannot exceed the cap.
 *
 * services/kycLimitService.assertFundingAllowedTx is called INSIDE the
 * transaction that moves the money. It takes a per-account transaction advisory
 * lock, then totals what the account already paid from the double-entry
 * journal. Two payments of one account therefore run one after the other, and
 * the second sees the first. Without the lock, every one of six parallel
 * payments would read an empty total and all of them would pass.
 *
 * The caps are the documented defaults (no admin setting row is written):
 * 200.00 a payment and 1000.00 in 30 days.
 */
const { PrismaClient, Prisma } = require('@prisma/client');

const url = process.env.TEST_DATABASE_URL;
if (!url) console.warn('[kyc-limit-concurrency.pg] TEST_DATABASE_URL not set — skipping.');
const run = url ? describe : describe.skip;

const ledger = require('../services/ledgerService');
const kyc = require('../services/kycLimitService');
const { creditNativeGhs, GHS_WALLET_CODE } = require('../src/services/nativeGhsWalletService');

const D = (v) => new Prisma.Decimal(String(v));
const DAY = 24 * 60 * 60 * 1000;

run('limit-based KYC concurrency (real PostgreSQL)', () => {
    let db;
    let seq = 0;
    const stamp = String(Date.now()).slice(-7);

    beforeAll(async () => {
        db = new PrismaClient();
    });

    afterAll(async () => {
        if (db) await db.$disconnect();
    });

    async function seedUser(kycStatus) {
        // A fresh account must start at nothing paid. The journal is append-only and
        // keyed by account name, so on a database another run already used, an
        // account name built from a new user id could meet rows a suite wrote for
        // that id before the user existed. Such an id is skipped, never counted.
        let user;
        let tag;
        for (let attempt = 0; attempt < 25; attempt += 1) {
            seq += 1;
            tag = `${stamp}-${seq}`;
            // eslint-disable-next-line no-await-in-loop
            user = await db.user.create({ data: { username: `kyc-lim-${tag}`, email: `kyc-lim-${tag}@t.test`, password: 'x', kycStatus } });
            // eslint-disable-next-line no-await-in-loop
            const stale = await kyc.usedPayGhs(db, user.id);
            if (stale.isZero()) break;
            user = null;
        }
        if (!user) throw new Error('could not find a user id with an empty ledger account');
        await db.$transaction((tx) => creditNativeGhs({ tx, userId: user.id, amountGhs: '5000.00', idempotencyKey: `test:kyc-limit:seed:${tag}` }));
        return { user, tag };
    }

    // One payment the way the money path does it: the guard, then the posting, in one transaction.
    function pay(user, tag, n, amount) {
        return db.$transaction(async (tx) => {
            await kyc.assertFundingAllowedTx(tx, { userId: user.id, currency: 'GHS', amountGhs: amount });
            await ledger.post(tx, {
                idempotencyKey: `test:kyc-limit:pay:${tag}:${n}`,
                entryType: 'ESCROW_LOCK',
                description: 'kyc limit test payment',
                userId: user.id,
                lines: [
                    { account: GHS_WALLET_CODE(user.id), debit: amount },
                    { account: `ghs:escrow:escrow-kyc-${tag}-${n}:locked`, credit: amount },
                ],
            });
        }, { maxWait: 60000, timeout: 60000 });
    }

    test('six parallel payments of 200.00 against a 1000.00 cap: exactly five pass, one is refused', async () => {
        const { user, tag } = await seedUser('UNVERIFIED');
        const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => pay(user, tag, n, '200.00')));
        const ok = results.filter((r) => r.status === 'fulfilled');
        const refused = results.filter((r) => r.status === 'rejected');
        expect(ok).toHaveLength(5);
        expect(refused).toHaveLength(1);
        expect(refused[0].reason).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', httpStatus: 403 });
        expect((await kyc.usedPayGhs(db, user.id)).toFixed(2)).toBe('1000.00');
    });

    test('the same six payments from a verified account are never limited', async () => {
        const { user, tag } = await seedUser('VERIFIED');
        const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => pay(user, tag, n, '200.00')));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(6);
    });

    test('a payment older than 30 days no longer uses the cap (the rolling window, on the real journal)', async () => {
        const { user, tag } = await seedUser('UNVERIFIED');
        for (let n = 1; n <= 5; n += 1) {
            // eslint-disable-next-line no-await-in-loop
            await pay(user, tag, n, '200.00');
        }
        await expect(pay(user, tag, 6, '0.01')).rejects.toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', kycLimit: expect.objectContaining({ reason: 'ROLLING_30_DAY', used: '1000.00', remaining: '0.00' }) });
        // Age one of the five payments past the window.
        const oldest = await db.journalEntry.findFirst({ where: { account: GHS_WALLET_CODE(user.id), entryType: 'ESCROW_LOCK' }, orderBy: { createdAt: 'asc' } });
        await db.journalEntry.update({ where: { id: oldest.id }, data: { createdAt: new Date(Date.now() - 31 * DAY) } });
        expect((await kyc.usedPayGhs(db, user.id)).toFixed(2)).toBe('800.00');
        await expect(pay(user, tag, 7, '200.00')).resolves.toBeUndefined();
    });

    test('exactly the per-payment cap passes and one pesewa over is refused, with nothing posted', async () => {
        const { user, tag } = await seedUser('UNVERIFIED');
        await expect(pay(user, tag, 1, '200.01')).rejects.toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', kycLimit: expect.objectContaining({ reason: 'PER_TRANSACTION', cap: '200.00' }) });
        expect((await kyc.usedPayGhs(db, user.id)).toFixed(2)).toBe('0.00');
        await expect(pay(user, tag, 2, '200.00')).resolves.toBeUndefined();
    });

    test('six parallel deposit initiations of 200.00 against a 1000.00 cap: exactly five are recorded, one is refused', async () => {
        const { user, tag } = await seedUser('UNVERIFIED');
        const initiate = (n) => db.$transaction(async (tx) => {
            await kyc.assertDepositAllowedTx(tx, { userId: user.id, amountGhs: '200.00' });
            await tx.transactionHistory.create({
                data: {
                    userId: user.id, type: 'DEPOSIT_FIAT', status: 'PENDING', amountUsdc: D('10'), feeUsdc: 0,
                    txHash: `KYC_DEP_${tag}_${n}`, initiatedByUserId: user.id,
                    metadata: { provider: 'MTN_MOMO', amountGhs: 200, amountGhsExact: '200.00' },
                },
            });
        }, { maxWait: 60000, timeout: 60000 });
        const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map(initiate));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
        const refused = results.filter((r) => r.status === 'rejected');
        expect(refused).toHaveLength(1);
        expect(refused[0].reason).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', kycLimit: expect.objectContaining({ requiredFor: 'deposit' }) });
        expect(await db.transactionHistory.count({ where: { userId: user.id, type: 'DEPOSIT_FIAT' } })).toBe(5);
        expect((await kyc.usedDepositGhs(db, user.id)).toFixed(2)).toBe('1000.00');
    });

    test('two different limited payers paying at the same instant do not deadlock on the limit lock', async () => {
        // Each payer takes only their OWN per-account lock, before any write, and
        // never a second one, so the limit lock adds no wait cycle.
        const a = await seedUser('UNVERIFIED');
        const b = await seedUser('UNVERIFIED');
        const results = await Promise.allSettled([
            pay(a.user, a.tag, 1, '50.00'), pay(b.user, b.tag, 1, '50.00'),
            pay(a.user, a.tag, 2, '50.00'), pay(b.user, b.tag, 2, '50.00'),
        ]);
        expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    });

    test('USDC is refused for an unverified account inside the transaction', async () => {
        const { user } = await seedUser('UNVERIFIED');
        await expect(db.$transaction((tx) => kyc.assertFundingAllowedTx(tx, { userId: user.id, currency: 'USDC' })))
            .rejects.toMatchObject({ code: 'KYC_REQUIRED' });
    });
});
