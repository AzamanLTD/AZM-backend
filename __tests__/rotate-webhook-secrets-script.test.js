// =============================================================================
// scripts/rotate-webhook-secrets.js: dry run by default, changes only with
// --apply/--deactivate and --yes, never prints a secret. Run against a stub
// client; the owner runs it against the real database at deploy.
// =============================================================================

const { main } = require('../scripts/rotate-webhook-secrets');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const HOOKS = [
    { id: 'wh-1', url: 'https://shop.example/hook', events: ['order.created'], isActive: true, createdAt: new Date('2026-05-01'), updatedAt: new Date('2026-05-01'), businessProfile: { id: 'b1', bizId: 'BIZ-1', businessName: 'Volta' }, secret: 'old-secret-1' },
    { id: 'wh-2', url: 'https://attacker.example/x', events: ['invoice.created'], isActive: true, createdAt: new Date('2026-11-01'), updatedAt: new Date('2026-11-01'), businessProfile: { id: 'b2', bizId: 'BIZ-2', businessName: 'Keta' }, secret: 'old-secret-2' },
];

function run(argv) {
    const updates = [];
    const prisma = schemaCheckedPrisma({
        businessWebhook: {
            findMany: async () => HOOKS.map(({ secret, ...h }) => h),
            update: async (args) => { updates.push(args); return {}; },
        },
    });
    const lines = [];
    return main(argv, { prisma, log: (l) => lines.push(l) }).then((result) => ({ result, updates, out: lines.join('\n') }));
}

test('the dry run lists every webhook and changes nothing', async () => {
    const { result, updates, out } = await run([]);
    expect(updates).toEqual([]);
    expect(result).toEqual({ rotated: [], deactivated: [] });
    expect(out).toContain('https://attacker.example/x');
    expect(out).toContain('dry run');
    expect(out).not.toContain('old-secret');
});

test('nothing changes without --yes', async () => {
    await expect(run(['--apply'])).rejects.toThrow('--yes');
});

test('--apply --yes rotates every secret, without printing the new ones', async () => {
    const { result, updates, out } = await run(['--apply', '--yes']);
    expect(result.rotated).toEqual(['wh-1', 'wh-2']);
    expect(updates.map((u) => u.where.id)).toEqual(['wh-1', 'wh-2']);
    for (const u of updates) {
        expect(u.data.secret).toMatch(/^[0-9a-f]{64}$/);
        expect(out).not.toContain(u.data.secret);
    }
});

describe('the rotation transaction', () => {
    // Prisma's defaults (maxWait 2 s, timeout 5 s) end a long rotation over a
    // remote link part-way, rolling it all back. The limits are now explicit.
    async function runCapturing(argv, count) {
        const many = Array.from({ length: count }, (_, i) => ({ ...HOOKS[0], id: `wh-${i}` }));
        const stub = schemaCheckedPrisma({
            businessWebhook: { findMany: async () => many.map(({ secret, ...h }) => h), update: async () => ({}) },
        });
        const calls = [];
        const prisma = {
            businessWebhook: stub.businessWebhook,
            $transaction: async (fn, options) => { calls.push(options); return fn(stub); },
        };
        await main(argv, { prisma, log: () => {} });
        return calls;
    }

    test('is one transaction with explicit, generous limits', async () => {
        const calls = await runCapturing(['--apply', '--yes'], 3);
        expect(calls).toHaveLength(1);
        expect(calls[0].maxWait).toBeGreaterThanOrEqual(30_000);
        expect(calls[0].timeout).toBeGreaterThanOrEqual(120_000);
    });

    test('grows with the number of webhooks', async () => {
        const [options] = await runCapturing(['--apply', '--yes'], 500);
        expect(options.timeout).toBeGreaterThanOrEqual(500 * 1_000);
    });

    test('the dry run opens no transaction', async () => {
        expect(await runCapturing([], 3)).toEqual([]);
    });
});

test('--deactivate turns off the listed webhooks only, and refuses unknown ids', async () => {
    const { result, updates } = await run(['--deactivate', 'wh-2', '--yes']);
    expect(result).toEqual({ rotated: [], deactivated: ['wh-2'] });
    expect(updates).toEqual([{ where: { id: 'wh-2' }, data: { isActive: false } }]);
    await expect(run(['--deactivate', 'nope', '--yes'])).rejects.toThrow('Not webhook ids: nope');
});
