'use strict';
// =============================================================================
// ACCOUNT DELETION (real PostgreSQL proofs)
//
// The in-memory store proves the logic; only a real database proves that every
// table and column in the erasure plan exists as written, that the enum and
// status filters of the blockers are valid SQL, that the row lock works, that
// the unique key decides a race, and that money rows survive an erasure. Runs
// only when TEST_DATABASE_URL is set (both CI lanes), against the disposable CI
// database; never against a real one.
// =============================================================================

const { PrismaClient } = require('@prisma/client');
const { createRequest, cancelRequest } = require('../services/accountDeletion/requestService');
const { computeBlockers } = require('../services/accountDeletion/blockers');
const { previewErasure, eraseAccount } = require('../services/accountDeletion/erasureService');
const { STATEMENTS } = require('../services/accountDeletion/erasurePlan');
const AccountDeletionWorker = require('../workers/accountDeletionWorker');

const url = process.env.TEST_DATABASE_URL;
const run = url ? describe : describe.skip;

run('Account deletion (real PostgreSQL)', () => {
    let db;
    let seq;
    const userIds = [];

    beforeAll(async () => {
        db = new PrismaClient();
        seq = Date.now();
    });

    afterAll(async () => {
        if (userIds.length) {
            await db.accountDeletionRequest.deleteMany({ where: { userId: { in: userIds } } });
            await db.auditLog.deleteMany({ where: { targetId: { in: userIds.map(String) }, action: { startsWith: 'ACCOUNT_DELETION' } } });
            await db.withdrawal.deleteMany({ where: { userId: { in: userIds } } });
            await db.notification.deleteMany({ where: { userId: { in: userIds } } });
            await db.refreshToken.deleteMany({ where: { userId: { in: userIds } } });
            await db.savedMomoAccount.deleteMany({ where: { userId: { in: userIds } } });
            await db.customerAddress.deleteMany({ where: { userId: { in: userIds } } });
            await db.accountFeedback.deleteMany({ where: { userId: { in: userIds } } });
            await db.user.deleteMany({ where: { id: { in: userIds } } });
        }
        await db.accountDeletionSetting.deleteMany({});
        await db.$disconnect();
    });

    beforeEach(async () => {
        await db.accountDeletionSetting.deleteMany({});
    });

    async function seedUser(extra = {}) {
        const n = seq++;
        const user = await db.user.create({
            data: {
                username: `acctdel-${n}`, email: `acctdel-${n}@test.azm`, password: 'x',
                displayName: 'Ama Test', phoneNumber: '+233200000000', legalName: 'Ama Test', googleId: `acctdel-g-${n}`, influencerCode: `ACCTDEL${n}`,
                ...extra,
            },
        });
        userIds.push(user.id);
        return user;
    }

    const turnOn = (over = {}) => db.accountDeletionSetting.upsert({
        where: { id: 1 }, create: { id: 1, enabled: true, dryRun: true, graceDays: 30, ...over }, update: { enabled: true, dryRun: true, graceDays: 30, ...over },
    });

    async function dueRequest(user, ref) {
        return db.accountDeletionRequest.create({
            data: {
                userId: user.id, activeKey: String(user.id), erasureRef: ref, status: 'PENDING',
                scheduledFor: new Date(Date.now() - 60000), requestedAt: new Date(Date.now() - 31 * 86400000),
            },
        });
    }

    test('every statement of the erasure plan is valid against the real schema', async () => {
        // A number no suite has used: some tables keep rows of a person who is gone,
        // and numbering starts again when another suite empties the people table.
        const user = await seedUser({ id: 2_100_000_000 });
        const steps = await previewErasure(db, user.id);
        expect(steps).toHaveLength(STATEMENTS.length);
        expect(steps.every((s) => s.count === 0)).toBe(true);
    });

    test('every blocker query is valid against the real schema, and a clean account has none', async () => {
        const user = await seedUser();
        expect(await computeBlockers(db, user.id)).toEqual([]);
    });

    test('a balance, an open withdrawal and an admin role each block, with exact amounts', async () => {
        const user = await seedUser({ availableBalance: '0.00000001', nativeGhsBalance: '12.50' });
        await db.withdrawal.create({ data: { amount: '1', userId: user.id, status: 'PENDING' } });
        const blockers = await computeBlockers(db, user.id);
        const byCode = Object.fromEntries(blockers.map((b) => [b.code, b]));
        expect(Object.keys(byCode).sort()).toEqual(['PENDING_WITHDRAWALS', 'WALLET_BALANCE']);
        expect(byCode.WALLET_BALANCE.detail).toEqual({ usdcAvailable: '0.00000001', cedis: '12.5' });
        const admin = await seedUser({ role: 'ADMIN' });
        expect((await computeBlockers(db, admin.id)).map((b) => b.code)).toEqual(['STAFF_ACCOUNT']);
        await db.withdrawal.updateMany({ where: { userId: user.id }, data: { status: 'COMPLETED' } });
        expect((await computeBlockers(db, user.id)).map((b) => b.code)).toEqual(['WALLET_BALANCE']);
    });

    test('a request stores 30 days ahead, one open per person, and a lost race is a refusal, not an error', async () => {
        await turnOn();
        const user = await seedUser();
        const results = await Promise.allSettled([createRequest(db, { userId: user.id }), createRequest(db, { userId: user.id })]);
        const ok = results.filter((r) => r.status === 'fulfilled');
        const refused = results.filter((r) => r.status === 'rejected');
        expect(ok).toHaveLength(1);
        expect(refused).toHaveLength(1);
        expect(refused[0].reason.code).toBe('ALREADY_REQUESTED');
        const row = await db.accountDeletionRequest.findFirst({ where: { userId: user.id } });
        expect(row.activeKey).toBe(String(user.id));
        expect(Math.round((row.scheduledFor - row.requestedAt) / 86400000)).toBe(30);
        const cancelled = await cancelRequest(db, { userId: user.id });
        expect(cancelled).toMatchObject({ status: 'CANCELLED', activeKey: null });
        await createRequest(db, { userId: user.id }); // closed rows do not count
        expect(await db.accountDeletionRequest.count({ where: { userId: user.id } })).toBe(2);
    });

    test('a request is refused with the blockers while money is held, and stores nothing', async () => {
        await turnOn();
        const user = await seedUser({ availableBalance: '5' });
        await expect(createRequest(db, { userId: user.id })).rejects.toMatchObject({ code: 'DELETION_BLOCKED', status: 409 });
        expect(await db.accountDeletionRequest.count({ where: { userId: user.id } })).toBe(0);
    });

    test('erasing removes the personal rows and the identity, keeps the money rows and the user id, and is audited', async () => {
        await turnOn({ dryRun: false });
        const user = await seedUser();
        const other = await seedUser();
        const ref = `ER-pg${user.id}`;
        await db.refreshToken.create({ data: { id: `acctdel-rt-${user.id}`, userId: user.id, expiresAt: new Date(Date.now() + 86400000) } });
        await db.notification.create({ data: { userId: user.id, title: 'hi', body: 'hello', category: 'GENERAL', actionPayload: {} } });
        await db.notification.create({ data: { userId: other.id, title: 'hi', body: 'hello', category: 'GENERAL', actionPayload: {} } });
        await db.savedMomoAccount.create({ data: { userId: user.id, nickname: 'mine', provider: 'MTN', phoneNumber: '+233200000000' } });
        await db.customerAddress.create({ data: { userId: user.id, line1: '1 Test Street' } });
        await db.accountFeedback.create({ data: { userId: user.id, textReason: 'leaving' } });
        await db.withdrawal.create({ data: { amount: '3', userId: user.id, status: 'COMPLETED', destination: '+233200000000' } });
        const request = await dueRequest(user, ref);

        const result = await eraseAccount({ prisma: db, request });
        expect(result.outcome).toBe('ERASED');

        const erased = await db.user.findUnique({ where: { id: user.id } });
        expect(erased).toMatchObject({
            id: user.id, isDeleted: true, username: `deleted_${ref}`, email: `${ref}@azaman.deleted`, displayName: null, phoneNumber: null,
            legalName: null, googleId: null, influencerCode: null, tokenVersion: user.tokenVersion + 1,
        });
        expect(erased.password.startsWith('!erased:')).toBe(true);
        expect(await db.notification.count({ where: { userId: user.id } })).toBe(0);
        expect(await db.refreshToken.count({ where: { userId: user.id } })).toBe(0);
        expect(await db.savedMomoAccount.count({ where: { userId: user.id } })).toBe(0);
        expect(await db.customerAddress.count({ where: { userId: user.id } })).toBe(0);
        expect(await db.accountFeedback.count({ where: { userId: user.id } })).toBe(0);
        // kept: the money record, still keyed to the same id
        const kept = await db.withdrawal.findMany({ where: { userId: user.id } });
        expect(kept).toHaveLength(1);
        expect(kept[0].destination).toBe('+233200000000');
        // the other person is untouched
        expect(await db.notification.count({ where: { userId: other.id } })).toBe(1);
        expect((await db.user.findUnique({ where: { id: other.id } })).isDeleted).toBe(false);
        // the request is closed and audited without personal data
        expect(await db.accountDeletionRequest.findUnique({ where: { id: request.id } })).toMatchObject({ status: 'COMPLETED', activeKey: null });
        const audit = await db.auditLog.findFirst({ where: { action: 'ACCOUNT_DELETION_ERASED', targetId: String(user.id) } });
        expect(audit).toBeTruthy();
        expect(JSON.stringify(audit.metadata)).not.toMatch(/acctdel|Ama Test|0200000000/);
        // a second run does nothing
        const again = await eraseAccount({ prisma: db, request: await db.accountDeletionRequest.findUnique({ where: { id: request.id } }) });
        expect(again.outcome).toBe('ALREADY_ERASED');
    });

    test('a balance that arrives during the grace period stops the erasure and changes nothing', async () => {
        await turnOn({ dryRun: false });
        const user = await seedUser({ availableBalance: '2' });
        await db.notification.create({ data: { userId: user.id, title: 'hi', body: 'hello', category: 'GENERAL', actionPayload: {} } });
        const request = await dueRequest(user, `ER-pg${user.id}`);
        const result = await eraseAccount({ prisma: db, request });
        expect(result.outcome).toBe('BLOCKED');
        expect((await db.user.findUnique({ where: { id: user.id } })).isDeleted).toBe(false);
        expect(await db.notification.count({ where: { userId: user.id } })).toBe(1);
    });

    test('the switch is read again inside the erasure: with deletion off, or the dry run on, nothing is erased', async () => {
        const user = await seedUser();
        const request = await dueRequest(user, `ER-pg${user.id}`);
        expect((await eraseAccount({ prisma: db, request })).outcome).toBe('HELD'); // no setting row at all
        await turnOn({ dryRun: true });
        expect((await eraseAccount({ prisma: db, request })).outcome).toBe('HELD');
        expect((await db.user.findUnique({ where: { id: user.id } })).isDeleted).toBe(false);
    });

    test('points are forfeited only with the person\'s agreement, are zeroed, and the amounts are audited', async () => {
        await turnOn({ dryRun: false });
        const user = await seedUser({ azmBalance: '120.5', activeDiscountCredit: '3' });
        const request = await dueRequest(user, `ER-pg${user.id}`);
        const held = await eraseAccount({ prisma: db, request });
        expect(held.outcome).toBe('BLOCKED');
        expect(held.blockers.map((b) => b.code)).toEqual(['FORFEIT_NOT_ACKNOWLEDGED']);
        expect(Number((await db.user.findUnique({ where: { id: user.id } })).azmBalance)).toBe(120.5);
        // agreed to lose less than is now held: earned since, so it waits for a fresh agreement
        const stale = await db.accountDeletionRequest.update({ where: { id: request.id }, data: { forfeitAcknowledgedAt: new Date(), forfeitSnapshot: { azmPoints: '100', discountCredit: '3' } } });
        const increased = await eraseAccount({ prisma: db, request: stale });
        expect(increased.outcome).toBe('BLOCKED');
        expect(increased.blockers.map((b) => b.code)).toEqual(['FORFEIT_INCREASED']);
        const agreed = await db.accountDeletionRequest.update({ where: { id: request.id }, data: { forfeitAcknowledgedAt: new Date(), forfeitSnapshot: { azmPoints: '120.5', discountCredit: '3' } } });
        expect((await eraseAccount({ prisma: db, request: agreed })).outcome).toBe('ERASED');
        const after = await db.user.findUnique({ where: { id: user.id } });
        expect(Number(after.azmBalance)).toBe(0);
        expect(Number(after.activeDiscountCredit)).toBe(0);
        const audit = await db.auditLog.findFirst({ where: { action: 'ACCOUNT_DELETION_ERASED', targetId: String(user.id) } });
        expect(audit.metadata.forfeited).toEqual({ azmPoints: '120.5', discountCredit: '3' });
    });

    test('an erased account cannot be credited: the database refuses it in every balance, and money for it is held, not credited', async () => {
        await turnOn({ dryRun: false });
        const user = await seedUser();
        const request = await dueRequest(user, `ER-pg${user.id}`);
        expect((await eraseAccount({ prisma: db, request })).outcome).toBe('ERASED');
        for (const col of ['availableBalance', 'vendorUnallocatedBalance', 'escrowLockedBalance', 'disputeEscrowBalance', 'nativeGhsBalance', 'azmBalance']) {
            await expect(db.user.update({ where: { id: user.id }, data: { [col]: { increment: 1 } } })).rejects.toThrow(/ACCOUNT_ERASED/);
        }
        expect(Number((await db.user.findUnique({ where: { id: user.id } })).availableBalance)).toBe(0);
        // the on-chain webhook path parks it instead
        const { parkIfErased } = require('../services/accountDeletion/lateMoney');
        const ref = `0xpg${user.id}`;
        expect(await parkIfErased(db, { userId: user.id, source: 'TATUM_CRYPTO', providerRef: ref, amount: '7.500000', currency: 'USDC' })).toBe(true);
        expect(await parkIfErased(db, { userId: user.id, source: 'TATUM_CRYPTO', providerRef: ref, amount: '7.500000', currency: 'USDC' })).toBe(true);
        expect(await db.unresolvedInboundFund.count({ where: { providerRef: ref } })).toBe(1);
        // a second output of the same transaction is its own hold; a retry of either lands on the same row
        expect(await parkIfErased(db, { userId: user.id, source: 'TATUM_CRYPTO', providerRef: ref, outputRef: '1', amount: '2.000000', currency: 'USDC' })).toBe(true);
        expect(await parkIfErased(db, { userId: user.id, source: 'TATUM_CRYPTO', providerRef: ref, outputRef: '1', amount: '2.000000', currency: 'USDC' })).toBe(true);
        expect(await db.unresolvedInboundFund.count({ where: { providerRef: ref } })).toBe(2);
        // a refused credit from a worker is flagged once, and the hold is settled once
        const { flagClosedAccount, isFlagged } = require('../services/accountDeletion/lateMoney');
        expect(await flagClosedAccount(db, { userId: user.id, source: 'ESCROW_EXPIRY', ref: `esc${user.id}`, amount: '5', currency: 'USDC' })).toBe(true);
        expect(await flagClosedAccount(db, { userId: user.id, source: 'ESCROW_EXPIRY', ref: `esc${user.id}`, amount: '5', currency: 'USDC' })).toBe(true);
        expect(await isFlagged(db, 'ESCROW_EXPIRY', `esc${user.id}`)).toBe(true);
        const { resolveFund } = require('../services/accountDeletion/inboundFunds');
        const held = await db.unresolvedInboundFund.findFirst({ where: { providerRef: `esc${user.id}` } });
        await resolveFund(db, { id: held.id, adminId: user.id, adminName: 'pg', body: { resolution: 'DISMISSED', note: 'test' } });
        await expect(resolveFund(db, { id: held.id, adminId: user.id, adminName: 'pg', body: { resolution: 'REFUNDED', refundReference: 'x' } })).rejects.toMatchObject({ code: 'ALREADY_RESOLVED' });
        await db.auditLog.deleteMany({ where: { action: 'ACCOUNT_DELETION_FUND_RESOLVED', targetId: held.id } });
        await db.unresolvedInboundFund.deleteMany({ where: { OR: [{ providerRef: ref }, { providerRef: `esc${user.id}` }] } });
    });

    test('a transaction frozen for a dispute blocks the deletion', async () => {
        const user = await seedUser();
        const row = await db.transactionHistory.create({ data: { userId: user.id, type: 'DEPOSIT_FIAT', amountUsdc: 1, status: 'FROZEN_DISPUTE', txHash: `frozen-${user.id}` } });
        expect((await computeBlockers(db, user.id)).map((b) => b.code)).toContain('DISPUTED_TRANSACTIONS');
        await db.transactionHistory.delete({ where: { id: row.id } });
    });

    test('a live account is credited as always, and the freeze check reads the real table', async () => {
        const live = await seedUser();
        await db.user.update({ where: { id: live.id }, data: { availableBalance: { increment: 2 } } });
        expect(Number((await db.user.findUnique({ where: { id: live.id } })).availableBalance)).toBe(2);
        await db.user.update({ where: { id: live.id }, data: { availableBalance: 0 } });
        const { deletionFreeze } = require('../services/accountDeletion/freeze');
        expect(await deletionFreeze(db, { userId: live.id, method: 'POST', path: '/api/trades/accept' })).toBeNull();
        await dueRequest(live, `ER-pgf${live.id}`);
        expect(await deletionFreeze(db, { userId: live.id, method: 'POST', path: '/api/trades/accept' })).toMatchObject({ code: 'ACCOUNT_DELETION_PENDING' });
        expect(await deletionFreeze(db, { userId: live.id, method: 'GET', path: '/api/orders' })).toBeNull();
    });

    test('the worker: off does nothing, dry run reports, live erases', async () => {
        const user = await seedUser();
        await db.notification.create({ data: { userId: user.id, title: 'hi', body: 'hello', category: 'GENERAL', actionPayload: {} } });
        const request = await dueRequest(user, `ER-pg${user.id}`);
        const worker = new AccountDeletionWorker(db);

        expect(await worker.tick()).toEqual({ skipped: 'disabled' });
        expect(await db.notification.count({ where: { userId: user.id } })).toBe(1);

        await turnOn({ dryRun: true });
        const dry = await worker.tick();
        expect(dry.dryRun).toBe(true);
        const reported = await db.accountDeletionRequest.findUnique({ where: { id: request.id } });
        expect(reported.status).toBe('PENDING');
        expect(reported.dryRunReport).toMatchObject({ wouldErase: true });
        expect(await db.notification.count({ where: { userId: user.id } })).toBe(1);
        expect((await db.user.findUnique({ where: { id: user.id } })).isDeleted).toBe(false);

        await turnOn({ dryRun: false });
        await db.accountDeletionRequest.update({ where: { id: request.id }, data: { nextAttemptAt: null } });
        const live = await worker.tick();
        expect(live.erased).toBeGreaterThanOrEqual(1);
        expect((await db.user.findUnique({ where: { id: user.id } })).isDeleted).toBe(true);
        expect(await db.notification.count({ where: { userId: user.id } })).toBe(0);
    });
});
