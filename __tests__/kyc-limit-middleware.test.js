// =============================================================================
// LIMIT-BASED KYC at the route boundary (owner decision, 14 Dec 2026).
//
// requireKyc(action) is unchanged: it still refuses every account that is not
// VERIFIED. requireKyc(action, { limit }) is the one opening: an UNVERIFIED or
// PENDING account passes while it stays inside the admin-set cedi caps, and is
// refused with KYC_LIMIT_EXCEEDED (cap, used, remaining, kycUrl) when it would
// go over. Proved here against the real middleware and the real mounted
// routers' source:
//   - which routes were opened (cedi pay and deposit) and which were NOT
//     (withdraw, P2P, trade, susu, USDC pay)
//   - the boundary, the rolling window, verified/admin/rejected accounts
//   - USDC and a missing or foreign escrow keep the hard refusal
//   - the status read carries the limit state, null when unknown
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { Prisma } = require('@prisma/client');
const { requireKyc } = require('../middleware/requireKyc');
const targets = require('../middleware/kycLimitTargets');
const kycController = require('../controllers/kycController');

const D = (v) => new Prisma.Decimal(String(v));
const DAY = 24 * 60 * 60 * 1000;

function makePrisma({ user, used = '0', deposits = [], escrow = null, caps = {}, failUser = false, failEscrow = false } = {}) {
    const calls = { aggregate: [], findMany: [] };
    return {
        calls,
        user: { findUnique: jest.fn(async () => { if (failUser) throw new Error('db down'); return user; }) },
        smartEscrow: { findUnique: jest.fn(async () => { if (failEscrow) throw new Error('db down'); return escrow; }) },
        journalEntry: { aggregate: jest.fn(async (args) => { calls.aggregate.push(args); return { _sum: { debit: used === null ? null : D(used) } }; }) },
        transactionHistory: { findMany: jest.fn(async (args) => { calls.findMany.push(args); return deposits; }) },
        adminMoneySettingRevision: {
            findFirst: jest.fn(async ({ where }) => (caps[where.key] ? {
                id: `r-${where.key}`, key: where.key, kind: 'ghs', valueText: caps[where.key], effectiveAt: new Date(0), createdAt: new Date(0), adminId: 1, reason: 't',
            } : null)),
        },
    };
}

async function run(mw, { prisma, body = {}, userId = 7, headers = {}, route = '/fund' } = {}) {
    const req = { user: { id: userId }, body, headers, method: 'POST', baseUrl: '/api/escrow', route: { path: route }, params: {}, app: { get: () => prisma } };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    let nexted = false;
    await mw(req, res, () => { nexted = true; });
    return { res, nexted };
}

const cedi = (amountGhs) => ({ limit: { kind: 'pay', resolve: async () => ({ currency: 'GHS', amountGhs }) } });
const unverified = { kycStatus: 'UNVERIFIED', role: 'USER' };

describe('a route without the limit option is exactly as strict as before', () => {
    test.each(['UNVERIFIED', 'PENDING', 'REJECTED'])('%s is refused on a hard-gated pay route', async (kycStatus) => {
        const prisma = makePrisma({ user: { kycStatus, role: 'USER' } });
        const { res, nexted } = await run(requireKyc('pay'), { prisma });
        expect(nexted).toBe(false);
        expect(res.statusCode).toBe(403);
        expect(res.body).toMatchObject({ success: false, kycStatus, requiredFor: 'pay' });
        expect(prisma.journalEntry.aggregate).not.toHaveBeenCalled();
    });

    test.each(['withdraw', 'p2p', 'trade', 'susu', 'deposit'])('%s with no limit option refuses an unverified account', async (action) => {
        const prisma = makePrisma({ user: unverified });
        const { res } = await run(requireKyc(action), { prisma });
        expect(res.statusCode).toBe(403);
        expect(res.body.code).toBe('KYC_REQUIRED');
    });
});

describe('the cedi limit route', () => {
    test('an unverified account inside both caps passes', async () => {
        const prisma = makePrisma({ user: unverified, used: '100.00' });
        const { nexted } = await run(requireKyc('pay', cedi('50.00')), { prisma });
        expect(nexted).toBe(true);
    });

    test('exactly at the per-transaction cap passes; one pesewa over is refused with the structured body', async () => {
        const at = await run(requireKyc('pay', cedi('200.00')), { prisma: makePrisma({ user: unverified }) });
        expect(at.nexted).toBe(true);
        const over = await run(requireKyc('pay', cedi('200.01')), { prisma: makePrisma({ user: unverified, used: '10.00' }) });
        expect(over.nexted).toBe(false);
        expect(over.res.statusCode).toBe(403);
        expect(over.res.body).toEqual(expect.objectContaining({
            success: false, code: 'KYC_LIMIT_EXCEEDED', requiredFor: 'pay', kycStatus: 'UNVERIFIED', currency: 'GHS',
            reason: 'PER_TRANSACTION', cap: '200.00', used: '10.00', remaining: '200.00',
            perTransactionLimit: '200.00', rolling30DayLimit: '1000.00', windowDays: 30, kycUrl: expect.any(String), retryable: false,
        }));
        expect(typeof over.res.body.message).toBe('string');
    });

    test('exactly at the rolling cap passes; over it names the rolling cap, what was used and what is left', async () => {
        const at = await run(requireKyc('pay', cedi('100.00')), { prisma: makePrisma({ user: unverified, used: '900.00' }) });
        expect(at.nexted).toBe(true);
        const over = await run(requireKyc('pay', cedi('100.01')), { prisma: makePrisma({ user: unverified, used: '900.00' }) });
        expect(over.res.statusCode).toBe(403);
        expect(over.res.body).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', reason: 'ROLLING_30_DAY', cap: '1000.00', used: '900.00', remaining: '100.00' });
    });

    test('the used total is read from the server journal over the last 30 days, never from the request', async () => {
        const prisma = makePrisma({ user: unverified, used: '0' });
        await run(requireKyc('pay', cedi('1.00')), { prisma, body: { used: '0', amountGhs: '1.00', alreadyPaid: 0 } });
        const where = prisma.calls.aggregate[0].where;
        expect(where.account).toBe('ghs:user:7:liability');
        expect(where.debit).toEqual({ gt: 0 });
        const since = where.createdAt.gte.getTime();
        expect(Math.abs(Date.now() - 30 * DAY - since)).toBeLessThan(5000);
        expect(where.entryType.notIn).toEqual(expect.arrayContaining(['WITHDRAWAL', 'DEPOSIT', 'ADJUSTMENT']));
    });

    test('an admin-set cap replaces the default', async () => {
        const caps = { kycUnverifiedPerTransactionGhs: '20.00', kycUnverifiedRolling30DayGhs: '30.00' };
        const over = await run(requireKyc('pay', cedi('25.00')), { prisma: makePrisma({ user: unverified, caps }) });
        expect(over.res.body).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', reason: 'PER_TRANSACTION', cap: '20.00' });
        const ok = await run(requireKyc('pay', cedi('20.00')), { prisma: makePrisma({ user: unverified, caps }) });
        expect(ok.nexted).toBe(true);
    });

    test('a cap of 0.00 closes the route to an unverified account', async () => {
        const caps = { kycUnverifiedPerTransactionGhs: '0.00', kycUnverifiedRolling30DayGhs: '0.00' };
        const { res } = await run(requireKyc('pay', cedi(null)), { prisma: makePrisma({ user: unverified, caps }) });
        expect(res.statusCode).toBe(403);
        expect(res.body.code).toBe('KYC_LIMIT_EXCEEDED');
    });

    test('when the amount is not known before the transaction, only "some room left" is checked here', async () => {
        const room = await run(requireKyc('pay', cedi(null)), { prisma: makePrisma({ user: unverified, used: '999.99' }) });
        expect(room.nexted).toBe(true);
        const full = await run(requireKyc('pay', cedi(null)), { prisma: makePrisma({ user: unverified, used: '1000.00' }) });
        expect(full.res.statusCode).toBe(403);
        expect(full.res.body).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', remaining: '0.00' });
    });

    test('PENDING is limited like UNVERIFIED', async () => {
        const { nexted } = await run(requireKyc('pay', cedi('10.00')), { prisma: makePrisma({ user: { kycStatus: 'PENDING', role: 'USER' } }) });
        expect(nexted).toBe(true);
    });

    test('REJECTED stays refused with its own code, whatever the amount', async () => {
        const prisma = makePrisma({ user: { kycStatus: 'REJECTED', role: 'USER' } });
        const { res, nexted } = await run(requireKyc('pay', cedi('1.00')), { prisma });
        expect(nexted).toBe(false);
        expect(res.body).toMatchObject({ code: 'KYC_REJECTED', kycStatus: 'REJECTED' });
        expect(prisma.journalEntry.aggregate).not.toHaveBeenCalled();
    });

    test('a VERIFIED account and an admin pass without any limit read', async () => {
        for (const user of [{ kycStatus: 'VERIFIED', role: 'USER' }, { kycStatus: 'UNVERIFIED', role: 'ADMIN' }]) {
            const prisma = makePrisma({ user });
            const { nexted } = await run(requireKyc('pay', cedi('999999.00')), { prisma });
            expect(nexted).toBe(true);
            expect(prisma.journalEntry.aggregate).not.toHaveBeenCalled();
            expect(prisma.adminMoneySettingRevision.findFirst).not.toHaveBeenCalled();
        }
    });

    test('a USDC target keeps the hard refusal', async () => {
        const prisma = makePrisma({ user: unverified });
        const { res, nexted } = await run(requireKyc('pay', { limit: { kind: 'pay', resolve: async () => ({ currency: 'USDC', amountGhs: null }) } }), { prisma });
        expect(nexted).toBe(false);
        expect(res.body).toMatchObject({ code: 'KYC_REQUIRED', requiredFor: 'pay' });
    });

    test('a target that cannot be resolved keeps the hard refusal', async () => {
        const { res, nexted } = await run(requireKyc('pay', { limit: { kind: 'pay', resolve: async () => null } }), { prisma: makePrisma({ user: unverified }) });
        expect(nexted).toBe(false);
        expect(res.body.code).toBe('KYC_REQUIRED');
    });

    test('failures fail closed with 503, never open', async () => {
        const noLookup = await run(requireKyc('pay', cedi('1.00')), { prisma: makePrisma({ failUser: true }) });
        expect(noLookup.nexted).toBe(false);
        expect(noLookup.res.statusCode).toBe(503);
        const noResolve = await run(requireKyc('pay', { limit: { kind: 'pay', resolve: async () => { throw new Error('x'); } } }), { prisma: makePrisma({ user: unverified }) });
        expect(noResolve.res.statusCode).toBe(503);
        const prisma = makePrisma({ user: unverified });
        prisma.journalEntry.aggregate = jest.fn(async () => { throw new Error('db down'); });
        const noTotal = await run(requireKyc('pay', cedi('1.00')), { prisma });
        expect(noTotal.nexted).toBe(false);
        expect(noTotal.res.statusCode).toBe(503);
    });
});

describe('a retry of a payment that already went through is replayed, not refused (idempotency)', () => {
    const { idempotency, fingerprintOf } = require('../middleware/idempotency');

    // The payment landed exactly on the cap: used 1000.00 now includes it.
    const atCap = () => makePrisma({ user: unverified, used: '1000.00' });

    function withClaims(prisma, rows) {
        prisma.financialOperation = {
            findUnique: jest.fn(async ({ where }) => rows.find((r) => r.userId === where.userId_endpoint_key.userId
                && r.endpoint === where.userId_endpoint_key.endpoint && r.key === where.userId_endpoint_key.key) || null),
            create: jest.fn(async ({ data }) => {
                if (rows.some((r) => r.userId === data.userId && r.endpoint === data.endpoint && r.key === data.key)) {
                    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
                }
                const row = { id: `op-${rows.length}`, ...data };
                rows.push(row);
                return row;
            }),
            updateMany: jest.fn(async () => ({ count: 1 })),
            deleteMany: jest.fn(async () => ({ count: 1 })),
        };
        return prisma;
    }

    test('the retry of a payment that landed exactly on the cap gets the stored 200, not KYC_LIMIT_EXCEEDED', async () => {
        const body = { escrowId: 'e1' };
        const prisma = withClaims(atCap(), []);
        prisma.smartEscrow.findUnique = jest.fn(async () => ({ currency: 'GHS', amountGhs: D('199.25'), feeGhs: D('0.75'), payerId: 7 }));
        const stored = { success: true, escrow: { id: 'e1', status: 'FUNDED' } };
        const req = { user: { id: 7 }, body, headers: { 'idempotency-key': 'k-1' }, method: 'POST', baseUrl: '/api/escrow', route: { path: '/fund' }, params: {}, app: { get: () => prisma } };
        const rows = [];
        withClaims(prisma, rows);
        rows.push({ id: 'op-0', userId: 7, endpoint: 'POST /api/escrow/fund', key: 'k-1', status: 'COMMITTED', fingerprint: fingerprintOf(req), statusCode: 200, responseBody: JSON.stringify(stored) });

        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        let executed = false;
        const gate = requireKyc('pay', { limit: { kind: 'pay', resolve: targets.escrowFundTarget } });
        await gate(req, res, async () => {
            await idempotency({ releaseOn4xx: true })(req, res, () => { executed = true; });
        });
        expect(executed).toBe(false); // never executed a second time
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(stored);
        expect(prisma.journalEntry.aggregate).not.toHaveBeenCalled();
    });

    test('a fresh key on the same full account is still refused (the cap still applies to a new payment)', async () => {
        const prisma = withClaims(atCap(), []);
        const { res, nexted } = await run(requireKyc('pay', cedi('200.00')), { prisma, headers: { 'idempotency-key': 'k-new' } });
        expect(nexted).toBe(false);
        expect(res.body.code).toBe('KYC_LIMIT_EXCEEDED');
        expect(prisma.financialOperation.findUnique).toHaveBeenCalledWith({
            where: { userId_endpoint_key: { userId: 7, endpoint: 'POST /api/escrow/fund', key: 'k-new' } },
            select: { id: true },
        });
    });

    test('a claim of someone else, or on another endpoint, does not skip the cap', async () => {
        const rows = [{ id: 'op-0', userId: 8, endpoint: 'POST /api/escrow/fund', key: 'k-1', status: 'COMMITTED' },
            { id: 'op-1', userId: 7, endpoint: 'POST /api/other', key: 'k-1', status: 'COMMITTED' }];
        const { res, nexted } = await run(requireKyc('pay', cedi('200.00')), { prisma: withClaims(atCap(), rows), headers: { 'idempotency-key': 'k-1' } });
        expect(nexted).toBe(false);
        expect(res.body.code).toBe('KYC_LIMIT_EXCEEDED');
    });

    test('no key, or an unreadable claim table, checks the cap as before', async () => {
        const none = await run(requireKyc('pay', cedi('200.00')), { prisma: withClaims(atCap(), []) });
        expect(none.res.body.code).toBe('KYC_LIMIT_EXCEEDED');
        const prisma = withClaims(atCap(), []);
        prisma.financialOperation.findUnique = jest.fn(async () => { throw new Error('db down'); });
        const broken = await run(requireKyc('pay', cedi('200.00')), { prisma, headers: { 'idempotency-key': 'k-1' } });
        expect(broken.nexted).toBe(false);
        expect(broken.res.body.code).toBe('KYC_LIMIT_EXCEEDED');
    });

    test('a replay never skips the HARD refusals (REJECTED, USDC) or a limit-less route', async () => {
        const rows = [{ id: 'op-0', userId: 7, endpoint: 'POST /api/escrow/fund', key: 'k-1', status: 'COMMITTED' }];
        const rejected = await run(requireKyc('pay', cedi('1.00')), { prisma: withClaims(makePrisma({ user: { kycStatus: 'REJECTED', role: 'USER' } }), rows), headers: { 'idempotency-key': 'k-1' } });
        expect(rejected.nexted).toBe(false);
        const hard = await run(requireKyc('pay'), { prisma: withClaims(makePrisma({ user: unverified }), rows), headers: { 'idempotency-key': 'k-1' } });
        expect(hard.nexted).toBe(false);
        expect(hard.res.body.code).toBe('KYC_REQUIRED');
    });
});

describe('the deposit limit route', () => {
    const depositMw = () => requireKyc('deposit', { limit: { kind: 'deposit', resolve: targets.depositTarget({ amountFields: ['amountGhs'] }) } });
    const completed = (amount, ageDays = 1) => ({ amountGhs: null, metadata: { amountGhs: amount }, status: 'COMPLETED', createdAt: new Date(Date.now() - ageDays * DAY) });

    test('an unverified account may deposit inside the caps, using the amount in the request', async () => {
        const { nexted } = await run(depositMw(), { prisma: makePrisma({ user: unverified }), body: { amountGhs: 150, provider: 'MTN_MOMO' } });
        expect(nexted).toBe(true);
    });

    test('over the per-deposit cap, or over what is left of the 30 days, is refused as a deposit', async () => {
        const per = await run(depositMw(), { prisma: makePrisma({ user: unverified }), body: { amountGhs: 200.01 } });
        expect(per.res.body).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', requiredFor: 'deposit', reason: 'PER_TRANSACTION' });
        const rolling = await run(depositMw(), { prisma: makePrisma({ user: unverified, deposits: [completed(900), completed(50)] }), body: { amountGhs: 100 } });
        expect(rolling.res.body).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', requiredFor: 'deposit', reason: 'ROLLING_30_DAY', used: '950.00', remaining: '50.00' });
        const exact = await run(depositMw(), { prisma: makePrisma({ user: unverified, deposits: [completed(900)] }), body: { amountGhs: 100 } });
        expect(exact.nexted).toBe(true);
    });

    test('deposits are totalled separately from payments', async () => {
        const prisma = makePrisma({ user: unverified, used: '999.00' });
        const { nexted } = await run(depositMw(), { prisma, body: { amountGhs: 100 } });
        expect(nexted).toBe(true);
        expect(prisma.journalEntry.aggregate).not.toHaveBeenCalled();
        const rows = prisma.calls.findMany[0];
        expect(rows.where).toMatchObject({ userId: 7, type: 'DEPOSIT_FIAT' });
    });

    test('an unreadable amount is left for the route validation and only needs some room', async () => {
        const { nexted } = await run(depositMw(), { prisma: makePrisma({ user: unverified }), body: { amountGhs: 'abc' } });
        expect(nexted).toBe(true);
    });

    test('the wallet deposit route refuses a non-cedi currency to an unverified account', async () => {
        const mw = requireKyc('deposit', { limit: { kind: 'deposit', resolve: targets.depositTarget({ amountFields: ['amount'], currencyField: 'currency' }) } });
        const usdc = await run(mw, { prisma: makePrisma({ user: unverified }), body: { amount: 10, currency: 'USDC' } });
        expect(usdc.res.body.code).toBe('KYC_REQUIRED');
        const ghs = await run(mw, { prisma: makePrisma({ user: unverified }), body: { amount: 10, currency: 'ghs' } });
        expect(ghs.nexted).toBe(true);
    });
});

describe('the escrow fund target comes from the stored escrow, not the request', () => {
    const mw = () => requireKyc('pay', { limit: { kind: 'pay', resolve: targets.escrowFundTarget } });
    const escrow = (over = {}) => ({ currency: 'GHS', amountGhs: D('150.00'), feeGhs: D('0.75'), payerId: 7, ...over });

    test('price plus fee of the caller\'s own cedi escrow is checked; a client amount is ignored', async () => {
        const ok = await run(mw(), { prisma: makePrisma({ user: unverified, escrow: escrow() }), body: { escrowId: 'e1', amountGhs: '1.00' } });
        expect(ok.nexted).toBe(true);
        const over = await run(mw(), { prisma: makePrisma({ user: unverified, escrow: escrow({ amountGhs: D('199.50') }) }), body: { escrowId: 'e1', amountGhs: '1.00' } });
        expect(over.res.body).toMatchObject({ code: 'KYC_LIMIT_EXCEEDED', reason: 'PER_TRANSACTION' });
        const atCap = await run(mw(), { prisma: makePrisma({ user: unverified, escrow: escrow({ amountGhs: D('199.25') }) }), body: { escrowId: 'e1' } });
        expect(atCap.nexted).toBe(true); // 199.25 + 0.75 = 200.00 exactly
    });

    test('a USDC escrow, someone else\'s escrow, a missing escrow and a missing id all keep the hard refusal', async () => {
        for (const [escrowRow, body] of [
            [escrow({ currency: 'USDC', amountGhs: null }), { escrowId: 'e1' }],
            [escrow({ currency: null }), { escrowId: 'e1' }],
            [escrow({ payerId: 8 }), { escrowId: 'e1' }],
            [null, { escrowId: 'e1' }],
            [escrow(), {}],
            [escrow(), { escrowId: 123 }],
        ]) {
            const { res, nexted } = await run(mw(), { prisma: makePrisma({ user: unverified, escrow: escrowRow }), body });
            expect(nexted).toBe(false);
            expect(res.body.code).toBe('KYC_REQUIRED');
        }
    });

    test('a failed escrow lookup fails closed', async () => {
        const { res, nexted } = await run(mw(), { prisma: makePrisma({ user: unverified, failEscrow: true }), body: { escrowId: 'e1' } });
        expect(nexted).toBe(false);
        expect(res.statusCode).toBe(503);
    });
});

describe('which routes were opened, pinned to the route source', () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'routes', f), 'utf-8');
    const routeFiles = fs.readdirSync(path.join(__dirname, '..', 'routes')).filter((f) => f.endsWith('.js'));

    test('the limit option appears only on the cedi pay and deposit routes', () => {
        const withLimit = routeFiles.filter((f) => /requireKyc\([^)]*\{\s*limit/.test(read(f)) || /depositLimit\s*=/.test(read(f)));
        expect(withLimit.sort()).toEqual(['depositRoutes.js', 'escrowRoutes.js', 'marketplaceRoutes.js', 'sharedBillRoutes.js', 'walletRoutes.js']);
    });

    test('withdrawals, payouts, P2P, trades, susu and USDC-only pay routes carry no limit option', () => {
        for (const f of routeFiles) {
            const src = read(f);
            for (const m of src.matchAll(/requireKyc\('(withdraw|p2p|trade|susu)'[^)]*\)/g)) {
                expect({ f, call: m[0] }).toEqual({ f, call: `requireKyc('${m[1]}')` });
            }
        }
        // USDC-denominated pay routes keep the plain hard gate.
        expect(read('businessRoutes.js')).toContain("requireKyc('pay'), invoiceCtrl.payInvoice");
        expect(read('dineInRoutes.js')).toContain("requireKyc('pay'), require2FA(), ctrl.confirmAndPay");
        expect(read('conversationRoutes.js')).toContain("const payMoneyGate = moneyGate('pay')");
    });

    test('the two deposit initiations and the wallet deposit route use the deposit limit; every other deposit-gated route is untouched', () => {
        const dep = read('depositRoutes.js');
        expect((dep.match(/requireKyc\('deposit', depositLimit\)/g) || [])).toHaveLength(2);
        expect(dep).not.toMatch(/requireKyc\('deposit'\)/);
        expect(read('walletRoutes.js')).toMatch(/'\/deposit\/initialize'[^\n]*requireKyc\('deposit', \{ limit/);
    });
});

describe('GET /kyc/status carries the limit state', () => {
    const makeApp = ({ user, used = '0', kycStatus = 'UNVERIFIED', failTotal = false } = {}) => {
        const prisma = makePrisma({ user: user === undefined ? { kycStatus, role: 'USER' } : user, used });
        if (failTotal) prisma.journalEntry.aggregate = jest.fn(async () => { throw new Error('db down'); });
        const kycService = { getStatus: async () => ({ success: true, kycStatus, legalName: null, idType: null, idNumber: null, canReinitialize: true }) };
        return { get: (k) => (k === 'prisma' ? prisma : k === 'kycService' ? kycService : null) };
    };
    const call = async (app) => {
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await kycController.getKycStatus({ user: { id: 7 }, app }, res);
        return res;
    };

    test('an unverified account sees limit, used and remaining in cedi, next to the status it already had', async () => {
        const res = await call(makeApp({ used: '250.00' }));
        expect(res.statusCode).toBe(200);
        expect(res.body.kyc).toMatchObject({
            status: 'UNVERIFIED', canReinitialize: true,
            limitApplies: true, limit: '1000.00', used: '250.00', remaining: '200.00',
            perTransactionLimit: '200.00', limitWindowDays: 30, limitCurrency: 'GHS',
        });
    });

    test('a verified account has no cap: the figures are null, not 0', async () => {
        const res = await call(makeApp({ kycStatus: 'VERIFIED' }));
        expect(res.body.kyc).toMatchObject({ status: 'VERIFIED', limitApplies: false, limit: null, used: null, remaining: null });
    });

    test('when the limit state cannot be read the figures are null and the status still answers', async () => {
        const res = await call(makeApp({ failTotal: true }));
        expect(res.statusCode).toBe(200);
        expect(res.body.kyc).toMatchObject({ status: 'UNVERIFIED', limitApplies: null, limit: null, used: null, remaining: null });
    });
});

// Route-order pins elsewhere (fx-transaction-gate, route-specific-fx-authorization-gate,
// wp-h-step-up-six-routes) find the replay layer in a route stack by the word
// "idempotency" in a handler's source. The KYC gate must never carry that word,
// or it is mistaken for the replay layer and every "gate before replay" pin fails.
describe('the KYC gate stays out of the replay-layer search', () => {
    const { requireKyc } = require('../middleware/requireKyc');
    const kycTargets = require('../middleware/kycLimitTargets');

    test('neither form of the gate mentions the replay layer in its source', () => {
        const plain = String(requireKyc('withdraw'));
        const limited = String(requireKyc('pay', { limit: { kind: 'pay', resolve: kycTargets.cediPaymentTarget } }));
        expect(plain).not.toMatch(/idempotency/i);
        expect(limited).not.toMatch(/idempotency/i);
    });

    test('on /api/wallet/withdraw the first handler that looks like the replay layer comes after the KYC gate and the USDC gate', () => {
        const router = require('../routes/walletRoutes');
        const layer = router.stack.find((l) => l.route && l.route.path === '/withdraw' && l.route.methods && l.route.methods.post);
        const stack = layer.route.stack;
        const idem = stack.findIndex((l) => /Idempotency-Key|idempotency/i.test(String(l.handle)));
        const kyc = stack.findIndex((l) => l.handle && l.handle.name === 'kycGate');
        const usdcGate = stack.findIndex((l) => String(l.handle).includes('freshFxRate') || String(l.handle).includes('usdcTransactionGate'));
        expect(kyc).toBeGreaterThanOrEqual(0);
        expect(usdcGate).toBeGreaterThanOrEqual(0);
        expect(idem).toBeGreaterThan(usdcGate);
        expect(usdcGate).toBeGreaterThan(kyc);
    });
});
