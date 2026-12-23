// __tests__/vault-compound-race.test.js
// =============================================================================
// Vault yield compounding credits each period ONCE.
//
// THE DEFECT: POST /api/vaults/:id/yield/compound read yieldLastCompoundAt,
// computed `earned` from it, then did an unconditional `increment`. Two
// concurrent requests read the same lastCompound, computed the same `earned`
// and BOTH incremented: the yield was credited twice.
//
// THE FIX (pinned here): the credit is a compare-and-set on the
// yieldLastCompoundAt value that `earned` was computed from (and on
// yieldEnabled). The loser matches no row, credits nothing and reports no
// earned figure.
//
// Part 1 runs without a database against a stub that applies the update's
// `where` the way Postgres does. Part 2 repeats the race on real PostgreSQL
// and SKIPS unless TEST_DATABASE_URL is set.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { Prisma } = require('@prisma/client');

const DAY_MS = 86400000;

const mkRes = () => {
    const res = {};
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (p) => { res.statusCode = res.statusCode || 200; res.payload = p; return res; };
    return res;
};
const mkReq = (prisma, userId, vaultId) => ({
    user: { id: userId },
    params: { id: vaultId },
    body: {},
    app: { get: (k) => (k === 'prisma' ? prisma : null) },
});

// A single-row vault store. Reads yield to the event loop first, so two
// concurrent requests both read before either writes — the race window.
function stubPrisma(initial) {
    let row = { ...initial };
    const tick = () => new Promise((r) => setImmediate(r));
    const sameInstant = (a, b) => (a === null || b === null ? a === b : new Date(a).getTime() === new Date(b).getTime());
    const matches = (where) => Object.entries(where).every(([k, v]) => (
        k === 'yieldLastCompoundAt' ? sameInstant(row[k] ?? null, v ?? null) : row[k] === v
    ));
    const apply = (data) => {
        for (const [k, v] of Object.entries(data)) {
            row[k] = v && typeof v === 'object' && 'increment' in v
                ? new Prisma.Decimal(row[k]).plus(v.increment)
                : v;
        }
    };
    return {
        get row() { return row; },
        vault: {
            findUnique: jest.fn(async () => { await tick(); return { ...row }; }),
            update: jest.fn(async ({ data }) => { await tick(); apply(data); return { ...row }; }),
            updateMany: jest.fn(async ({ where, data }) => {
                await tick();
                if (!matches(where)) return { count: 0 };
                apply(data);
                return { count: 1 };
            }),
        },
    };
}

describe('compound credits a period once (stubbed store)', () => {
    const { compound } = require('../controllers/vaultYieldController');

    function vault(overrides = {}) {
        return {
            id: 'v-1', userId: 7, status: 'ACTIVE', yieldEnabled: true,
            yieldApr: new Prisma.Decimal('0.0450'),
            currentAmountUsdc: new Prisma.Decimal('1000'),
            yieldEarnedUsdc: new Prisma.Decimal('0'),
            startDate: new Date(Date.now() - 60 * DAY_MS),
            yieldLastCompoundAt: new Date(Date.now() - 30 * DAY_MS),
            ...overrides,
        };
    }

    test('two concurrent compounds credit exactly once', async () => {
        const prisma = stubPrisma(vault());
        const [a, b] = [mkRes(), mkRes()];
        await Promise.all([
            compound(mkReq(prisma, 7, 'v-1'), a),
            compound(mkReq(prisma, 7, 'v-1'), b),
        ]);

        const winners = [a, b].filter((r) => typeof r.payload.earned === 'number' && r.payload.earned > 0);
        const losers = [a, b].filter((r) => r.payload.alreadyCompounded === true);
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0].payload).not.toHaveProperty('earned');
        expect(losers[0].payload.success).toBe(true);

        const earned = winners[0].payload.earned;
        expect(new Prisma.Decimal(prisma.row.yieldEarnedUsdc).toNumber()).toBeCloseTo(earned, 8);
        expect(new Prisma.Decimal(prisma.row.currentAmountUsdc).toNumber()).toBeCloseTo(1000 + earned, 8);
    });

    test('a vault never compounded before (null lastCompound) is also credited once', async () => {
        const prisma = stubPrisma(vault({ yieldLastCompoundAt: null }));
        const [a, b] = [mkRes(), mkRes()];
        await Promise.all([
            compound(mkReq(prisma, 7, 'v-1'), a),
            compound(mkReq(prisma, 7, 'v-1'), b),
        ]);
        const credited = [a, b].filter((r) => r.payload.earned > 0);
        expect(credited).toHaveLength(1);
        expect(new Prisma.Decimal(prisma.row.yieldEarnedUsdc).toNumber()).toBeCloseTo(credited[0].payload.earned, 8);
    });

    test('a compound racing a disable credits nothing and says yield is not enabled', async () => {
        const prisma = stubPrisma(vault());
        const res = mkRes();
        const pending = compound(mkReq(prisma, 7, 'v-1'), res);
        // Disable lands between the compound's read and its write.
        await new Promise((r) => setImmediate(r));
        prisma.row.yieldEnabled = false;
        await pending;
        expect(res.statusCode).toBe(400);
        expect(res.payload.message).toBe('Yield not enabled');
        expect(new Prisma.Decimal(prisma.row.yieldEarnedUsdc).toNumber()).toBe(0);
    });

    test('a single compound still credits and returns the updated vault', async () => {
        const prisma = stubPrisma(vault());
        const res = mkRes();
        await compound(mkReq(prisma, 7, 'v-1'), res);
        expect(res.payload.earned).toBeGreaterThan(0);
        expect(new Prisma.Decimal(res.payload.vault.yieldEarnedUsdc).toNumber()).toBeCloseTo(res.payload.earned, 8);
    });
});

const hasDb = !!process.env.TEST_DATABASE_URL;
const describeOrSkip = hasDb ? describe : describe.skip;

describeOrSkip('compound credits a period once (real PostgreSQL)', () => {
    let prisma;
    let compound;
    const created = { vaultIds: [], userIds: [] };

    beforeAll(() => {
        process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
        process.env.NODE_ENV = 'test';
        const { PrismaClient } = require('@prisma/client');
        prisma = new PrismaClient();
        ({ compound } = require('../controllers/vaultYieldController'));
    });

    afterAll(async () => {
        if (!prisma) return;
        if (created.vaultIds.length) await prisma.vault.deleteMany({ where: { id: { in: created.vaultIds } } });
        if (created.userIds.length) await prisma.user.deleteMany({ where: { id: { in: created.userIds } } });
        await prisma.$disconnect();
    });

    test('two concurrent compounds credit exactly once', async () => {
        const { seedUser } = require('./helpers/factories');
        const user = await seedUser(prisma, { availableBalance: 0 });
        created.userIds.push(user.id);
        const v = await prisma.vault.create({
            data: {
                userId: user.id,
                name: 'Race test',
                targetAmountUsdc: 5000,
                currentAmountUsdc: 1000,
                rulesAcceptedAt: new Date(),
                maturityDate: new Date(Date.now() + 365 * DAY_MS),
                startDate: new Date(Date.now() - 60 * DAY_MS),
                yieldEnabled: true,
                yieldStrategy: 'AAVE',
                yieldApr: 0.045,
                yieldLastCompoundAt: new Date(Date.now() - 30 * DAY_MS),
            },
        });
        created.vaultIds.push(v.id);

        // Force the race: both requests' first reads complete before either
        // writes. Everything else goes straight to the real client.
        let release;
        const bothRead = new Promise((r) => { release = r; });
        let reads = 0;
        const racing = {
            vault: {
                findUnique: async (args) => {
                    const row = await prisma.vault.findUnique(args);
                    if (reads < 2) {
                        reads += 1;
                        if (reads === 2) release();
                        await bothRead;
                    }
                    return row;
                },
                updateMany: (args) => prisma.vault.updateMany(args),
                update: (args) => prisma.vault.update(args),
            },
        };

        const [a, b] = [mkRes(), mkRes()];
        await Promise.all([
            compound(mkReq(racing, user.id, v.id), a),
            compound(mkReq(racing, user.id, v.id), b),
        ]);

        const credited = [a, b].filter((r) => r.payload.earned > 0);
        expect(credited).toHaveLength(1);
        expect([a, b].filter((r) => r.payload.alreadyCompounded === true)).toHaveLength(1);

        const after = await prisma.vault.findUnique({ where: { id: v.id } });
        expect(new Prisma.Decimal(after.yieldEarnedUsdc).toNumber()).toBeCloseTo(credited[0].payload.earned, 6);
        expect(new Prisma.Decimal(after.currentAmountUsdc).toNumber()).toBeCloseTo(1000 + credited[0].payload.earned, 6);
    });
});
