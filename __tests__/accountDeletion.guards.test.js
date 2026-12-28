/**
 * The two guards that close the gaps around an erasure:
 *   - the FREEZE: while a deletion request is open, money-moving writes are paused, so a new order,
 *     booking or payment cannot slip in between the final check and the erasure;
 *   - LATE MONEY: money that arrives for an erased account is held for a person, never credited.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/walletAddressService', () => ({
    ...jest.requireActual('../services/walletAddressService'),
    resolveOwner: jest.fn(),
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { protect } = require('../middleware/authMiddleware');
const { isFrozenRequest, deletionFreeze } = require('../services/accountDeletion/freeze');
const { parkIfErased } = require('../services/accountDeletion/lateMoney');
const { resolveOwner } = require('../services/walletAddressService');
const depositController = require('../controllers/depositController');
const { person, createStore, NOW } = require('../test-support/accountDeletionFixtures');

const openRequest = (status) => ({ id: 'r1', userId: 10, activeKey: status === 'PENDING' || status === 'PROCESSING' ? '10' : null, erasureRef: `ER-${status}`, status, scheduledFor: NOW, requestedAt: NOW, updatedAt: NOW, createdAt: NOW });

function app(requests) {
    const prisma = createStore({ user: [person(10), person(11)], accountDeletionRequest: requests });
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use(protect, (req, res) => res.json({ ok: true, path: req.path }));
    return { a, prisma };
}
const bearer = (id) => `Bearer ${jwt.sign({ id, role: 'USER', tokenVersion: 3 }, process.env.JWT_SECRET)}`;

describe('the freeze', () => {
    test.each([
        ['POST', '/api/storefront/7/checkout'], ['POST', '/api/storefront/7/order'], ['POST', '/api/transit/bookings'], ['POST', '/api/reservations'],
        ['POST', '/api/dine-in/tabs'], ['POST', '/api/dine-in/tables/abc/join'], ['POST', '/api/p2p/ping/accept'], ['POST', '/api/vaults/4/deposit'],
        ['POST', '/api/shared-vaults/4/deposit'], ['POST', '/api/azm-auction/bid'], ['POST', '/api/azm-convert'], ['POST', '/api/cross-border-susu'],
        ['POST', '/api/azm/spend/ad-boost'], ['POST', '/api/store-rewards/business/3/redeem'], ['POST', '/api/trades/accept'], ['POST', '/api/susu/groups'],
        ['POST', '/api/p2p/complete'], ['POST', '/api/p2p/underpayment'], ['POST', '/api/p2p/overpayment'],
        ['POST', '/api/vendor/apply'], ['POST', '/api/ads/create'],
        ['POST', '/api/v1/trades/initiate'], ['POST', '/api/wallet/deposit/initialize'],
    ])('%s %s is paused while a request is open', async (method, path) => {
        const { a } = app([openRequest('PENDING')]);
        const res = await request(a)[method.toLowerCase()](path).set('Authorization', bearer(10)).send({});
        expect(res.status).toBe(423);
        expect(res.body).toMatchObject({ success: false, code: 'ACCOUNT_DELETION_PENDING' });
    });

    test('a request the worker has claimed also freezes', async () => {
        const { a } = app([openRequest('PROCESSING')]);
        expect((await request(a).post('/api/trades/accept').set('Authorization', bearer(10)).send({})).status).toBe(423);
    });

    test.each([
        ['GET', '/api/orders'], ['GET', '/api/wallet/balance'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/refresh'],
        ['POST', '/api/chat/send'], ['POST', '/api/direct-messages/send'], ['POST', '/api/wallet/withdraw'], ['POST', '/api/withdraw/fiat'],
        ['POST', '/api/trades/dispute'], ['POST', '/api/trades/decline'], ['POST', '/api/escrow/satisfy'],
        ['POST', '/api/reservations/5/cancel'], ['POST', '/api/business-os/orders/5/refund'], ['PATCH', '/api/orders/5/status'],
        ['POST', '/api/payment-requests/5/decline'], ['POST', '/api/vaults/5/break'], ['POST', '/api/azm-stake/unstake'], ['PUT', '/api/users/me/profile'], ['POST', '/api/users/me/deletion-request/cancel'], ['POST', '/api/users/me/deletion-request'],
    ])('%s %s is not paused: reading, chatting, signing out and cancelling always work', async (method, path) => {
        const { a } = app([openRequest('PENDING')]);
        const res = await request(a)[method.toLowerCase()](path).set('Authorization', bearer(10)).send({});
        expect(res.status).toBe(200);
    });

    test('nothing is paused without an open request: none, cancelled or completed', async () => {
        for (const requests of [[], [openRequest('CANCELLED')], [openRequest('COMPLETED')]]) {
            const { a } = app(requests);
            expect((await request(a).post('/api/trades/accept').set('Authorization', bearer(10)).send({})).status).toBe(200);
        }
    });

    test('it is per person: someone else\'s request freezes nobody else', async () => {
        const { a } = app([openRequest('PENDING')]);
        expect((await request(a).post('/api/trades/accept').set('Authorization', bearer(11)).send({})).status).toBe(200);
    });

    test('a database without the table is not frozen; any other failure is refused, never waved through', async () => {
        const { a, prisma } = app([openRequest('PENDING')]);
        prisma.accountDeletionRequest.findFirst = async () => { throw Object.assign(new Error('missing'), { code: 'P2021' }); };
        expect((await request(a).post('/api/trades/accept').set('Authorization', bearer(10)).send({})).status).toBe(200);
        prisma.accountDeletionRequest.findFirst = async () => { throw new Error('db down'); };
        expect((await request(a).post('/api/trades/accept').set('Authorization', bearer(10)).send({})).status).toBe(503);
    });

    test('a store with no deletion table at all (older stubs, a client not yet regenerated) is unaffected', async () => {
        expect(await deletionFreeze({}, { userId: 1, method: 'POST', path: '/api/trades/accept' })).toBeNull();
    });

    test('the path rule', () => {
        expect(isFrozenRequest('POST', '/api/trades/accept')).toBe(true);
        expect(isFrozenRequest('post', '/api/v1/trades/accept?x=1')).toBe(true);
        expect(isFrozenRequest('get', '/api/trades/accept')).toBe(false);
        expect(isFrozenRequest('POST', '/api/users/me/deletion-request/cancel')).toBe(false);
        expect(isFrozenRequest('POST', '/api/chat/send')).toBe(false);
        expect(isFrozenRequest('POST', '/api/not-a-known-mount/thing')).toBe(false);
    });
});

describe('late money', () => {
    const erased = (extra = {}) => person(10, { isDeleted: true, ...extra });
    const fund = { source: 'TATUM_CRYPTO', providerRef: '0xhash1', amount: '25.000000', currency: 'USDC' };

    test('money for an erased account is held, once, and the caller is told not to credit', async () => {
        const prisma = createStore({ user: [erased()] });
        expect(await parkIfErased(prisma, { userId: 10, ...fund })).toBe(true);
        expect(await parkIfErased(prisma, { userId: 10, ...fund })).toBe(true); // a provider retry: the same row
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(1);
        expect(prisma.tables.unresolvedInboundFund[0]).toMatchObject({ userId: 10, source: 'TATUM_CRYPTO', providerRef: '0xhash1', status: 'OPEN' });
    });

    test('a live account is not touched: nothing is held', async () => {
        const prisma = createStore({ user: [person(10)] });
        expect(await parkIfErased(prisma, { userId: 10, ...fund })).toBe(false);
        expect(prisma.tables.unresolvedInboundFund).toHaveLength(0);
    });

    test('doubt is not a pass: a failure to read or to record is thrown to the caller', async () => {
        const prisma = createStore({ user: [erased()] });
        prisma.user.findUnique = async () => { throw new Error('db down'); };
        await expect(parkIfErased(prisma, { userId: 10, ...fund })).rejects.toThrow('db down');
        const p2 = createStore({ user: [erased()] });
        p2.unresolvedInboundFund.create = async () => { throw new Error('write failed'); };
        await expect(parkIfErased(p2, { userId: 10, ...fund })).rejects.toThrow('write failed');
    });

    describe('the on-chain webhook', () => {
        const savedSecret = process.env.TATUM_WEBHOOK_SECRET;
        beforeAll(() => { process.env.TATUM_WEBHOOK_SECRET = 'test_tatum_webhook_secret'; });
        afterAll(() => { if (savedSecret === undefined) delete process.env.TATUM_WEBHOOK_SECRET; else process.env.TATUM_WEBHOOK_SECRET = savedSecret; });
        const call = async (prisma, body) => {
            const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
            await depositController.tatumCryptoWebhook({
                body, headers: {}, rawBody: JSON.stringify(body),
                app: { get: (k) => ({ prisma, tatumService: null, socketio: null, emitBalanceUpdate: null }[k]) },
            }, res);
            return res;
        };
        const hook = { address: '0xabc', txId: '0xhash9', amount: '12.5', asset: 'USDC' };

        test('a deposit to the old address of an erased account is acknowledged, held, and credits nothing', async () => {
            const prisma = createStore({ user: [erased()] });
            resolveOwner.mockResolvedValue({ userId: 10, walletAddress: '0xabc' });
            const res = await call(prisma, hook);
            expect(res.statusCode).toBe(200);
            expect(res.body).toMatchObject({ success: true, data: { held: true } });
            expect(prisma.tables.unresolvedInboundFund).toEqual([expect.objectContaining({ userId: 10, providerRef: '0xhash9', amount: '12.500000', currency: 'USDC' })]);
            expect(prisma.tables.user.find((u) => u.id === 10).availableBalance).toBe(0);
            expect(prisma.tables.transactionHistory).toHaveLength(0);
            // the provider retries: still one held row, still nothing credited
            await call(prisma, hook);
            expect(prisma.tables.unresolvedInboundFund).toHaveLength(1);
        });

        test('a redelivery of a deposit that was already credited (and then spent) is not held a second time', async () => {
            // The credit happened while the account was live; the person spent it, asked to be
            // deleted and was erased. The provider now redelivers the same webhook.
            const prisma = createStore({ user: [erased()], transactionHistory: [{ id: 501, userId: 10, txHash: '0xhash9', type: 'DEPOSIT', status: 'COMPLETED', amountUsdc: 12.5 }] });
            resolveOwner.mockResolvedValue({ userId: 10, walletAddress: '0xabc' });
            const res = await call(prisma, hook);
            expect(res.statusCode).toBe(200);
            expect(res.body.data).toMatchObject({ alreadyProcessed: true });
            expect(prisma.tables.unresolvedInboundFund).toHaveLength(0);
            expect(prisma.tables.user.find((u) => u.id === 10).availableBalance).toBe(0);
        });

        test('a transaction paying two outputs keeps a hold for each, and a retry of either lands on the same row', async () => {
            const prisma = createStore({ user: [erased()] });
            resolveOwner.mockResolvedValue({ userId: 10, walletAddress: '0xabc' });
            await call(prisma, { ...hook, logIndex: 0 });
            await call(prisma, { ...hook, logIndex: 1, amount: '3' });
            await call(prisma, { ...hook, logIndex: 1, amount: '3' });
            const rows = prisma.tables.unresolvedInboundFund;
            expect(rows).toHaveLength(2);
            expect(rows.map((r) => r.outputRef).sort()).toEqual(['0', '1']);
            expect(rows.map((r) => r.amount).sort()).toEqual(['12.500000', '3.000000']);
        });

        test('the replay lookup runs before the hold in the source', () => {
            const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'controllers', 'depositController.js'), 'utf8');
            expect(src.indexOf('transactionHistory.findUnique')).toBeLessThan(src.indexOf('parkIfErased(prisma'));
        });

        test('the guard is in front of the credit in the source, so no later edit can slip a credit before it', () => {
            const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'controllers', 'depositController.js'), 'utf8');
            const park = src.indexOf('parkIfErased(prisma');
            const credit = src.indexOf("availableBalance: { increment: amountUsdc }");
            expect(park).toBeGreaterThan(-1);
            expect(credit).toBeGreaterThan(park);
        });
    });
});

describe('the database trigger is part of the release, as the last line of defence', () => {
    test('it exists in the DDL and the migration, and only refuses an increase on a row that is already deleted', () => {
        const { GUARD_DDL } = require('../infra/lib/accountDeletionDdl');
        const text = GUARD_DDL.join('\n');
        expect(text).toMatch(/WHEN \(OLD\."isDeleted"\)/);
        for (const col of ['availableBalance', 'vendorUnallocatedBalance', 'escrowLockedBalance', 'disputeEscrowBalance', 'nativeGhsBalance', 'azmBalance']) {
            expect(text).toContain(`NEW."${col}" > OLD."${col}"`);
        }
        expect(text).toMatch(/ACCOUNT_ERASED/);
        expect(text).not.toMatch(/\b(DROP|DELETE|TRUNCATE)\b/i);
    });
});
