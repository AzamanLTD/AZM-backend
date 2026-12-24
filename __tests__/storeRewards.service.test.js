/**
 * Store rewards: program set-up, progress and issuing, the till, and the weekly
 * draw, run through the real services on a schema-driven in-memory store
 * (test-support/storeRewardsPrismaStub.js), which refuses any column the Prisma
 * schema does not have and enforces its unique indexes. Every instant is
 * injected; nothing reads today's date.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { createStore } = require('../test-support/storeRewardsPrismaStub');
const limitsSvc = require('../services/storeRewards/limits');
const programSvc = require('../services/storeRewards/programService');
const progressSvc = require('../services/storeRewards/progressService');
const redemptionSvc = require('../services/storeRewards/redemptionService');
const drawSvc = require('../services/storeRewards/drawService');

const OWNER = 1; const STAFF = 2; const ANA = 10; const BEN = 11; const CY = 12; const DEE = 13; const SHARER = 14;
const BIZ = 'biz-1';
const SET_UP_AT = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-16T12:00:00Z'); // a Wednesday; the week of 14 Dec is open
const days = (n) => n * 86400000;

let seq = 0;
function world() {
    const prisma = createStore({
        user: [
            { id: OWNER, username: 'owner', phoneHash: 'hash-owner' }, { id: STAFF, username: 'staff', phoneHash: null },
            { id: ANA, username: 'ana', phoneHash: null }, { id: BEN, username: 'ben', phoneHash: null },
            { id: CY, username: 'cy', phoneHash: null }, { id: DEE, username: 'dee', phoneHash: null },
            { id: SHARER, username: 'sharer', phoneHash: 'hash-owner' },
        ],
        businessProfile: [{ id: BIZ, userId: OWNER, businessName: 'Kofi Kitchen', kybStatus: 'VERIFIED' }, { id: 'biz-2', userId: 99, businessName: 'Other', kybStatus: 'VERIFIED' }],
        businessEmployee: [{ id: 'emp-1', businessProfileId: BIZ, userId: STAFF, status: 'ACTIVE' }],
    });
    const order = (customerId, iso, { amount = '25.00', status = 'COMPLETED', business = BIZ } = {}) => {
        seq += 1;
        prisma.tables.businessOrder.push({ id: `ord-${seq}`, businessProfileId: business, customerId, status, amountGhs: amount, createdAt: new Date(iso) });
        return `ord-${seq}`;
    };
    return { prisma, order };
}

async function configured(w, { ruleBody = { kind: 'ORDER_COUNT', threshold: 3 }, rewardBody = {}, programBody = {} } = {}) {
    const { prisma } = w;
    await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { timezone: 'Africa/Accra', ...programBody } });
    const reward = await programSvc.createReward(prisma, {
        businessProfileId: BIZ, actorUserId: OWNER,
        body: { type: 'DISCOUNT_PERCENT', title: '20% off your next order', percentOff: '20.00', faceValueCedi: '10.00', validDays: 3, ...rewardBody },
    });
    const rule = await programSvc.createRule(prisma, { businessProfileId: BIZ, actorUserId: OWNER, now: SET_UP_AT, body: { ...ruleBody, rewardId: reward.id } });
    const program = await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } });
    return { reward, rule, program };
}

const threeOrders = (w, user) => ['2026-12-03', '2026-12-05', '2026-12-08'].forEach((d) => w.order(user, `${d}T10:00:00Z`));

describe('the platform limits', () => {
    test('defaults are low and come back as numbers and exact cedi strings', async () => {
        const { prisma } = world();
        const l = await limitsSvc.getLimits(prisma);
        expect(l).toMatchObject({ killSwitch: false, requireKybVerified: true, maxPercentOff: '30.00', maxRewardValueCedi: '200.00', drawEntryCapPerCustomer: 10, drawCooloffDays: 7, source: 'defaults' });
    });

    test('an admin change is validated, written, and audited together', async () => {
        const { prisma } = world();
        const l = await limitsSvc.updateLimits(prisma, { adminId: 5, adminName: 'admin', body: { maxPercentOff: '25.00', maxValidDays: 7 }, ipAddress: '1.2.3.4' });
        expect(l).toMatchObject({ maxPercentOff: '25.00', maxValidDays: 7, source: 'admin', updatedById: 5 });
        expect(prisma.tables.auditLog).toHaveLength(1);
        expect(prisma.tables.auditLog[0]).toMatchObject({ action: 'STORE_REWARD_LIMITS_UPDATE', actorId: 5 });
    });

    test.each([
        [{ maxPercentOff: '120.00' }], [{ maxPercentOff: 30 }], [{ maxValidDays: 0 }], [{ drawEntryCapPerCustomer: 1.5 }],
        [{ nonsense: 1 }], [{ killSwitch: 'yes' }], [{}], [{ minThreshold: 50, maxThreshold: 10 }],
    ])('a bad change is refused and nothing is written: %j', async (body) => {
        const { prisma } = world();
        await expect(limitsSvc.updateLimits(prisma, { adminId: 5, body })).rejects.toMatchObject({ name: 'StoreRewardsError' });
        expect(prisma.tables.storeRewardLimits).toHaveLength(0);
        expect(prisma.tables.auditLog).toHaveLength(0);
    });
});

describe('the business sets up its program', () => {
    test('the first save creates it OFF; it cannot be switched on without a rule and a reward', async () => {
        const { prisma } = world();
        const created = await programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } });
        expect(created.enabled).toBe(false);
        await expect(programSvc.saveProgram(prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } })).rejects.toMatchObject({ code: 'PROGRAM_INCOMPLETE' });
    });

    test('an unverified business cannot switch rewards on', async () => {
        const w = world();
        w.prisma.tables.businessProfile[0].kybStatus = 'UNVERIFIED';
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: {} });
        await expect(programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } })).rejects.toMatchObject({ code: 'KYB_REQUIRED' });
    });

    test('the platform kill switch stops it being switched on', async () => {
        const w = world();
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: {} });
        await limitsSvc.updateLimits(w.prisma, { adminId: 5, body: { killSwitch: true } });
        await expect(programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } })).rejects.toMatchObject({ code: 'REWARDS_DISABLED' });
    });

    test('rewards are refused outside the admin limits, naming the limit', async () => {
        const w = world();
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: {} });
        const make = (over) => programSvc.createReward(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { type: 'DISCOUNT_PERCENT', title: 'x', percentOff: '10.00', faceValueCedi: '5.00', validDays: 3, ...over } });
        await expect(make({ percentOff: '31.00' })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', detail: { limit: 'maxPercentOff' } });
        await expect(make({ validDays: 15 })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', detail: { limit: 'maxValidDays' } });
        await expect(make({ faceValueCedi: '200.01' })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', detail: { limit: 'maxRewardValueCedi' } });
        await expect(make({ type: 'FREE_ITEM' })).rejects.toMatchObject({ code: 'INVALID_VALUE' });
        // A raised admin limit lets the same reward through.
        await limitsSvc.updateLimits(w.prisma, { adminId: 5, body: { maxPercentOff: '50.00' } });
        await expect(make({ percentOff: '31.00' })).resolves.toMatchObject({ percentOff: '31.00' });
    });

    test('free item, fixed discount and bundle ("date night") rewards are all accepted', async () => {
        const w = world();
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: {} });
        const mk = (body) => programSvc.createReward(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { validDays: 5, ...body } });
        expect(await mk({ type: 'FREE_ITEM', title: 'Free coffee', itemName: 'Coffee', faceValueCedi: '12.00' })).toMatchObject({ itemName: 'Coffee' });
        expect(await mk({ type: 'DISCOUNT_FIXED', title: 'GHS 15 off', amountOffCedi: '15.00' })).toMatchObject({ amountOffCedi: '15.00', faceValueCedi: '15.00' });
        const bundle = await mk({ type: 'BUNDLE', title: 'Date night', bundleItems: [{ name: 'Main', qty: 2 }, { name: 'Dessert', qty: 1 }], bundlePriceCedi: '120.00', faceValueCedi: '40.00' });
        expect(bundle.bundleItems).toHaveLength(2);
    });

    test('a rule is bounded by the limits, must name an active reward, and counts only from creation', async () => {
        const w = world();
        const { reward } = await configured(w);
        const rule = (over) => programSvc.createRule(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, now: SET_UP_AT, body: { kind: 'ORDER_COUNT', threshold: 3, rewardId: reward.id, ...over } });
        await expect(rule({ threshold: 1 })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
        await expect(rule({ kind: 'ORDER_STREAK', threshold: 3, graceUnits: 2 })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED', detail: { limit: 'maxGraceUnits' } });
        await expect(rule({ rewardId: 'nope' })).rejects.toMatchObject({ code: 'REWARD_NOT_FOUND' });
        const ok = await rule({ kind: 'SPEND_CEDI', thresholdCedi: '100.00', threshold: undefined });
        expect(ok.thresholdCedi).toBe('100.00');
        expect(w.prisma.tables.storeRewardRule.find((r) => r.id === ok.id).countFrom).toEqual(SET_UP_AT);
    });

    test('every change bumps the version and leaves an audit event', async () => {
        const w = world();
        const { program } = await configured(w);
        const row = w.prisma.tables.storeRewardProgram[0];
        expect(row.version).toBeGreaterThan(1);
        expect(program.enabled).toBe(true);
        expect(w.prisma.tables.storeRewardEvent.filter((e) => e.type === 'PROGRAM_CHANGED').length).toBeGreaterThanOrEqual(4);
    });

    test('archiving a reward archives the rules that grant it and keeps issued vouchers', async () => {
        const w = world();
        const { reward, rule } = await configured(w);
        await programSvc.archiveReward(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, rewardId: reward.id });
        expect(w.prisma.tables.storeRewardRule.find((r) => r.id === rule.id).status).toBe('ARCHIVED');
        expect(w.prisma.tables.storeReward).toHaveLength(1);
    });
});

describe('progress and issuing, from paid orders only', () => {
    test('three paid orders earn one voucher, issued exactly once however often it is read', async () => {
        const w = world();
        await configured(w);
        threeOrders(w, ANA);
        const first = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(first).toHaveLength(1);
        for (let i = 0; i < 3; i += 1) expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        expect(w.prisma.tables.storeRewardGrant).toHaveLength(1);
        expect(w.prisma.tables.storeRewardGrant[0]).toMatchObject({ userId: ANA, businessProfileId: BIZ, status: 'AVAILABLE', source: 'RULE' });
        expect(w.prisma.tables.storeRewardEvent.filter((e) => e.type === 'GRANTED')).toHaveLength(1);
    });

    test('two requests at once still issue one voucher', async () => {
        const w = world();
        await configured(w);
        threeOrders(w, ANA);
        const results = await Promise.all([1, 2, 3].map(() => progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })));
        expect(results.flat()).toHaveLength(1);
        expect(w.prisma.tables.storeRewardGrant).toHaveLength(1);
        expect(w.prisma.tables.storeReward[0].issuedCount).toBe(1);
    });

    test('the voucher expires the configured number of days after it is granted', async () => {
        const w = world();
        await configured(w);
        threeOrders(w, ANA);
        const [g] = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(g.expiresAt.getTime() - g.grantedAt.getTime()).toBe(days(3));
    });

    test('unpaid, cancelled, refunded and disputed orders never count; nor do orders from before the rule', async () => {
        const w = world();
        await configured(w);
        w.order(ANA, '2026-12-03T10:00:00Z', { status: 'AWAITING_PAYMENT' });
        w.order(ANA, '2026-12-04T10:00:00Z', { status: 'CANCELLED' });
        w.order(ANA, '2026-12-05T10:00:00Z', { status: 'REFUNDED' });
        w.order(ANA, '2026-12-06T10:00:00Z', { status: 'DISPUTED' });
        w.order(ANA, '2026-11-20T10:00:00Z'); // before the rule existed
        w.order(ANA, '2026-12-07T10:00:00Z', { business: 'biz-2' }); // another store
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        const p = await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(p.orderCount).toBe(0);
        expect(p.rules[0].progress).toMatchObject({ current: 0, target: 3, remaining: 3 });
    });

    test('a refund after the fact lowers progress at once, because progress is never stored', async () => {
        const w = world();
        await configured(w);
        ['2026-12-03', '2026-12-05'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        const last = w.order(ANA, '2026-12-08T10:00:00Z');
        w.prisma.tables.businessOrder.find((o) => o.id === last).status = 'REFUNDED';
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        expect((await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).orderCount).toBe(2);
    });

    test('orders below the platform minimum do not count; an order with no cedi amount cannot be shown to qualify', async () => {
        const w = world();
        await configured(w);
        w.order(ANA, '2026-12-03T10:00:00Z', { amount: '0.50' });
        w.order(ANA, '2026-12-04T10:00:00Z', { amount: null });
        w.order(ANA, '2026-12-05T10:00:00Z');
        expect((await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).orderCount).toBe(1);
    });

    test('progress reports unknown as null, never 0', async () => {
        const w = world();
        const p0 = await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(p0).toMatchObject({ programState: 'NONE', orderCount: null, spendCedi: null, lastOrderAt: null, vouchersAvailable: null, rules: [] });
        await configured(w, { ruleBody: { kind: 'SPEND_CEDI', thresholdCedi: '100.00' } });
        w.order(ANA, '2026-12-03T10:00:00Z', { amount: '40.00' });
        const p = await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(p.rules[0].progress).toMatchObject({ unit: 'cedi', current: '40.00', target: '100.00', remaining: '60.00' });
        expect(p.spendCedi).toBe('40.00');
    });

    test('no self-dealing: the owner, staff and anyone sharing the owner\'s phone earn nothing', async () => {
        const w = world();
        await configured(w);
        for (const user of [OWNER, STAFF, SHARER]) threeOrders(w, user);
        for (const user of [OWNER, STAFF, SHARER]) {
            expect(await progressSvc.evaluateCustomer(w.prisma, { userId: user, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        }
        expect(w.prisma.tables.storeRewardGrant).toHaveLength(0);
        const p = await progressSvc.getProgress(w.prisma, { userId: STAFF, businessProfileId: BIZ, now: NOW });
        expect(p.excluded).toBe('STAFF');
        expect((await progressSvc.getProgress(w.prisma, { userId: OWNER, businessProfileId: BIZ, now: NOW })).excluded).toBe('OWNER');
        expect((await progressSvc.getProgress(w.prisma, { userId: SHARER, businessProfileId: BIZ, now: NOW })).excluded).toBe('SHARED_PHONE');
    });

    test('moving the owner\'s number to a second account does not make that account a stranger', async () => {
        const w = world();
        await configured(w);
        const { hashPhone } = require('../services/identity/phoneHash');
        const [owner, ana] = [OWNER, ANA].map((id) => w.prisma.tables.user.find((u) => u.id === id));
        const excluded = async () => (await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).excluded;
        const shared = '+233900123456';
        // The number is proved on ANA's account now; the owner's keeps it as typed text.
        Object.assign(owner, { phoneNumber: shared, phoneHash: null });
        Object.assign(ana, { phoneNumber: shared, phoneHash: hashPhone(shared) });
        expect(await excluded()).toBe('SHARED_PHONE');
        Object.assign(owner, { phoneHash: hashPhone(shared) });
        Object.assign(ana, { phoneHash: null });
        expect(await excluded()).toBe('SHARED_PHONE');
        Object.assign(ana, { phoneNumber: '+233900654321' });
        expect(await excluded()).not.toBe('SHARED_PHONE');
    });

    test('a paused program, a platform kill switch and an unverified business issue nothing', async () => {
        const w = world();
        await configured(w);
        threeOrders(w, ANA);
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: false } });
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { enabled: true } });
        await limitsSvc.updateLimits(w.prisma, { adminId: 5, body: { killSwitch: true } });
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        expect((await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).programState).toBe('PLATFORM_OFF');
        await limitsSvc.updateLimits(w.prisma, { adminId: 5, body: { killSwitch: false } });
        w.prisma.tables.businessProfile[0].kybStatus = 'PENDING';
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        // Paused keeps the progress: back to verified, the voucher is issued.
        w.prisma.tables.businessProfile[0].kybStatus = 'VERIFIED';
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(1);
    });

    test('the reward\'s own issue cap and the per-customer weekly cap hold', async () => {
        const w = world();
        await configured(w, { rewardBody: { totalIssueCap: 1 } });
        threeOrders(w, ANA); threeOrders(w, BEN);
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(1);
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: BEN, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        expect(w.prisma.tables.storeReward[0].issuedCount).toBe(1);
    });

    test('a repeatable rule keeps earning, but no more than the weekly cap a customer may be given', async () => {
        const w = world();
        await configured(w, { ruleBody: { kind: 'ORDER_COUNT', threshold: 2, repeatable: true } });
        ['03', '04', '05', '06', '07', '08', '09', '10'].forEach((d) => w.order(ANA, `2026-12-${d}T10:00:00Z`));
        const first = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(first).toHaveLength(2); // 4 cycles earned, weekly cap of 2
        // A week later the rest is released, once each.
        const later = new Date(NOW.getTime() + days(8));
        const second = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: later });
        expect(second).toHaveLength(2);
        expect(w.prisma.tables.storeRewardGrant).toHaveLength(4);
        expect(new Set(w.prisma.tables.storeRewardGrant.map((g) => g.idempotencyKey)).size).toBe(4);
    });

    test('a weekly streak rule is judged on the business calendar and the injected clock', async () => {
        const w = world();
        await configured(w, { ruleBody: { kind: 'ORDER_STREAK', threshold: 3, streakUnit: 'WEEK', graceUnits: 0 } });
        ['2026-12-01', '2026-12-08', '2026-12-15'].forEach((d) => w.order(ANA, `${d}T10:00:00Z`));
        ['2026-12-01', '2026-12-15'].forEach((d) => w.order(BEN, `${d}T10:00:00Z`)); // missed a week
        const p = await progressSvc.getProgress(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(p.rules[0].progress).toMatchObject({ unit: 'weeks', current: 3, target: 3, streak: { current: 3, longest: 3 } });
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toHaveLength(1);
        expect(await progressSvc.evaluateCustomer(w.prisma, { userId: BEN, businessProfileId: BIZ, now: NOW })).toHaveLength(0);
        expect((await progressSvc.getProgress(w.prisma, { userId: BEN, businessProfileId: BIZ, now: NOW })).rules[0].progress.streak.current).toBe(1);
    });

    test('onOrderPaid issues for the order\'s customer and never throws', async () => {
        const w = world();
        await configured(w);
        threeOrders(w, ANA);
        const id = w.order(ANA, '2026-12-09T10:00:00Z');
        expect(await progressSvc.onOrderPaid(w.prisma, id, { now: NOW })).toHaveLength(1);
        expect(await progressSvc.onOrderPaid({ businessOrder: { findUnique: async () => { throw new Error('db down'); } } }, id, { now: NOW })).toEqual([]);
    });
});

describe('the wallet and the till', () => {
    async function held(w) {
        await configured(w);
        threeOrders(w, ANA);
        const [grant] = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        return grant;
    }

    test('the wallet lists available vouchers first with days left; expiry reads from the date', async () => {
        const w = world();
        const g = await held(w);
        let wallet = await redemptionSvc.listWallet(w.prisma, { userId: ANA, now: NOW });
        expect(wallet).toHaveLength(1);
        expect(wallet[0]).toMatchObject({ id: g.id, status: 'AVAILABLE', daysLeft: 3, businessName: 'Kofi Kitchen', reward: { title: '20% off your next order', percentOff: '20.00' } });
        wallet = await redemptionSvc.listWallet(w.prisma, { userId: ANA, now: new Date(NOW.getTime() + days(4)) });
        expect(wallet[0]).toMatchObject({ status: 'EXPIRED', daysLeft: null });
        expect(await redemptionSvc.listWallet(w.prisma, { userId: BEN, now: NOW })).toEqual([]);
    });

    test('only the owner of a voucher can ask for its code, and the code is stored only as a hash', async () => {
        const w = world();
        const g = await held(w);
        await expect(redemptionSvc.requestCode(w.prisma, { userId: BEN, grantId: g.id, now: NOW })).rejects.toMatchObject({ code: 'GRANT_NOT_FOUND' });
        const { code, codeExpiresAt } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
        expect(codeExpiresAt.getTime() - NOW.getTime()).toBe(10 * 60 * 1000);
        const row = w.prisma.tables.storeRewardGrant[0];
        expect(row.codeHash).toHaveLength(64);
        expect(JSON.stringify(row)).not.toContain(code);
    });

    test('staff redeem a code once; the server then says used, and the code is spent', async () => {
        const w = world();
        const g = await held(w);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        const r = await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code: code.toLowerCase().replace(/(....)(....)/, '$1-$2'), now: NOW });
        expect(r).toMatchObject({ status: 'REDEEMED', replayed: false, customer: { userId: ANA, username: 'ana' }, reward: { title: '20% off your next order' } });
        const row = w.prisma.tables.storeRewardGrant[0];
        expect(row).toMatchObject({ status: 'REDEEMED', redeemedByUserId: STAFF, codeHash: null });
        expect(w.prisma.tables.storeRewardEvent.some((e) => e.type === 'REDEEMED' && e.actorUserId === STAFF)).toBe(true);
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, now: NOW })).rejects.toMatchObject({ code: 'INVALID_CODE' });
        expect((await redemptionSvc.listWallet(w.prisma, { userId: ANA, now: NOW }))[0].status).toBe('REDEEMED');
    });

    test('the same till press repeated with the same key answers the same and redeems once', async () => {
        const w = world();
        const g = await held(w);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        const a = await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, redemptionKey: 'till-press-1', now: NOW });
        const b = await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, redemptionKey: 'till-press-1', now: NOW });
        expect(a.replayed).toBe(false);
        expect(b).toMatchObject({ replayed: true, grantId: a.grantId, status: 'REDEEMED' });
        expect(w.prisma.tables.storeRewardEvent.filter((e) => e.type === 'REDEEMED')).toHaveLength(1);
    });

    test('two tills at once: exactly one wins', async () => {
        const w = world();
        const g = await held(w);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        const results = await Promise.allSettled([1, 2].map((i) => redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, redemptionKey: `k${i}`, now: NOW })));
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(w.prisma.tables.storeRewardGrant[0].status).toBe('REDEEMED');
    });

    test('a code works only at the business that issued the voucher, and never for the customer\'s own staff seat', async () => {
        const w = world();
        const g = await held(w);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: 'biz-2', actorUserId: 99, code, now: NOW })).rejects.toMatchObject({ code: 'INVALID_CODE' });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: ANA, code, now: NOW })).rejects.toMatchObject({ code: 'SELF_REDEMPTION' });
        expect(w.prisma.tables.storeRewardGrant[0].status).toBe('AVAILABLE');
    });

    test('an expired voucher, an expired code and a cancelled voucher are refused', async () => {
        const w = world();
        const g = await held(w);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, now: new Date(NOW.getTime() + 11 * 60 * 1000) })).rejects.toMatchObject({ code: 'CODE_EXPIRED' });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, now: new Date(NOW.getTime() + days(4)) })).rejects.toMatchObject({ code: 'VOUCHER_EXPIRED' });
        await redemptionSvc.revokeGrant(w.prisma, { grantId: g.id, businessProfileId: BIZ, actorUserId: OWNER, reason: 'Given by mistake', now: NOW });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, now: NOW })).rejects.toMatchObject({ code: 'INVALID_CODE' });
        await expect(redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW })).rejects.toMatchObject({ code: 'VOUCHER_REVOKED' });
        expect(w.prisma.tables.storeRewardEvent.some((e) => e.type === 'REVOKED' && e.detail.reason === 'Given by mistake')).toBe(true);
    });

    test('a used voucher cannot be cancelled, and a cancel needs a reason', async () => {
        const w = world();
        const g = await held(w);
        await expect(redemptionSvc.revokeGrant(w.prisma, { grantId: g.id, actorUserId: OWNER, reason: '' })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, now: NOW });
        await expect(redemptionSvc.revokeGrant(w.prisma, { grantId: g.id, actorUserId: OWNER, reason: 'oops' })).rejects.toMatchObject({ code: 'ALREADY_REDEEMED' });
    });

    test('five wrong codes lock the till for a few minutes', async () => {
        const w = world();
        await held(w);
        for (let i = 0; i < 5; i += 1) {
            await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code: 'ABCDEFGH', now: NOW })).rejects.toMatchObject({ code: 'INVALID_CODE' });
        }
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code: 'ABCDEFGH', now: NOW })).rejects.toMatchObject({ code: 'TOO_MANY_ATTEMPTS' });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code: 'ABCDEFGH', now: new Date(NOW.getTime() + 11 * 60 * 1000) })).rejects.toMatchObject({ code: 'INVALID_CODE' });
    });

    test('the order a voucher is applied to must be this customer\'s order here, and the discount is worked out on it', async () => {
        const w = world();
        const g = await held(w);
        const mine = w.order(ANA, '2026-12-16T10:00:00Z', { amount: '50.00', status: 'PAID' });
        const theirs = w.order(BEN, '2026-12-16T10:00:00Z', { amount: '50.00', status: 'PAID' });
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, orderId: theirs, now: NOW })).rejects.toMatchObject({ code: 'ORDER_MISMATCH' });
        const r = await redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, orderId: mine, now: NOW });
        expect(r).toMatchObject({ redeemedOrderId: mine, discountCedi: '10.00' });
    });

    test('the daily limit per customer at one store holds', async () => {
        const w = world();
        await configured(w, { ruleBody: { kind: 'ORDER_COUNT', threshold: 2, repeatable: true } });
        await limitsSvc.updateLimits(w.prisma, { adminId: 5, body: { maxRedemptionsPerCustomerPerDay: 1, maxGrantsPerCustomerPerWeek: 5 } });
        ['03', '04', '05', '06'].forEach((d) => w.order(ANA, `2026-12-${d}T10:00:00Z`));
        const grants = await progressSvc.evaluateCustomer(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW });
        expect(grants).toHaveLength(2);
        const codes = [];
        for (const g of grants) codes.push((await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: g.id, now: NOW })).code);
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code: codes[0], now: NOW })).resolves.toMatchObject({ status: 'REDEEMED' });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code: codes[1], now: NOW })).rejects.toMatchObject({ code: 'DAILY_LIMIT' });
        // The next day it is allowed again.
        const tomorrow = new Date(NOW.getTime() + days(1) + 1000);
        const { code } = await redemptionSvc.requestCode(w.prisma, { userId: ANA, grantId: grants[1].id, now: tomorrow });
        await expect(redemptionSvc.redeem(w.prisma, { businessProfileId: BIZ, actorUserId: STAFF, code, now: tomorrow })).resolves.toMatchObject({ status: 'REDEEMED' });
    });

    test('the business sees the vouchers it issued, with customer names and cedi values, never a ranking', async () => {
        const w = world();
        await held(w);
        const rows = await redemptionSvc.listForBusiness(w.prisma, { businessProfileId: BIZ, now: NOW });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ customer: { username: 'ana' }, faceValueCedi: '10.00', status: 'AVAILABLE' });
        expect(Object.keys(rows[0])).not.toEqual(expect.arrayContaining(['rank', 'usdc']));
    });

    test('a job can write EXPIRED onto lapsed vouchers', async () => {
        const w = world();
        await held(w);
        expect(await redemptionSvc.expireDueGrants(w.prisma, { now: NOW })).toEqual({ expired: 0 });
        expect(await redemptionSvc.expireDueGrants(w.prisma, { now: new Date(NOW.getTime() + days(5)) })).toEqual({ expired: 1 });
        expect(w.prisma.tables.storeRewardGrant[0].status).toBe('EXPIRED');
        expect(w.prisma.tables.storeRewardEvent.some((e) => e.type === 'EXPIRED')).toBe(true);
    });
});

describe('the weekly draw', () => {
    const WEEK = '2026-12-07'; // Monday; closed by NOW (Wed 16 Dec)
    async function drawWorld(over = {}) {
        const w = world();
        await configured(w, { rewardBody: { drawPrize: true, faceValueCedi: '10.00', ...(over.rewardBody || {}) }, programBody: {} });
        await programSvc.saveProgram(w.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { drawEnabled: true, drawWeeklyBudgetCedi: over.budget || '30.00', drawWinnersPerWeek: over.winners || 2 } });
        [ANA, BEN, CY, DEE].forEach((u, i) => { for (let k = 0; k <= i; k += 1) w.order(u, `2026-12-${String(8 + k).padStart(2, '0')}T10:00:00Z`); });
        return w;
    }

    test('the draw can only run for a finished week, once, and only if the business turned it on', async () => {
        const w = await drawWorld();
        await expect(drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, weekKey: '2026-12-14', now: NOW })).rejects.toMatchObject({ code: 'WEEK_NOT_CLOSED' });
        await expect(drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, weekKey: '2026-12-08', now: NOW })).rejects.toMatchObject({ code: 'INVALID_WEEK' });
        const w2 = world();
        await configured(w2);
        await expect(drawSvc.runWeeklyDraw(w2.prisma, { businessProfileId: BIZ, weekKey: WEEK, now: NOW })).rejects.toMatchObject({ code: 'DRAW_OFF' });
    });

    test('a draw picks winners by activity, grants each a voucher, records seed and entries, and can be verified', async () => {
        const w = await drawWorld();
        const { draw, alreadyRun } = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, actorUserId: 5, seed: 'fixed-seed', now: NOW });
        expect(alreadyRun).toBe(false);
        expect(draw).toMatchObject({ status: 'DONE', weekKey: WEEK, algorithm: 'sha256-weighted-v1', budgetCedi: '30.00', spentCedi: '20.00', verification: { commitmentOk: true, winnersOk: true } });
        expect(draw.winners).toHaveLength(2);
        expect(draw.entries.map((e) => e.userId)).toEqual([ANA, BEN, CY, DEE]);
        const grants = w.prisma.tables.storeRewardGrant.filter((g) => g.source === 'DRAW');
        expect(grants.map((g) => g.userId).sort()).toEqual(draw.winners.map((x) => x.userId).sort());
        expect(grants.every((g) => g.drawId === draw.id && g.status === 'AVAILABLE')).toBe(true);
        expect(w.prisma.tables.storeRewardEvent.some((e) => e.type === 'DRAW_RUN' && e.drawId === draw.id)).toBe(true);
    });

    test('running it again returns the same draw and grants nothing more', async () => {
        const w = await drawWorld();
        const a = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 'one', now: NOW });
        const b = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 'two', now: NOW });
        expect(b.alreadyRun).toBe(true);
        expect(b.draw.id).toBe(a.draw.id);
        expect(w.prisma.tables.storeRewardGrant.filter((g) => g.source === 'DRAW')).toHaveLength(2);
    });

    test('a heavy buyer is capped, and the owner, staff and a shared-phone account never enter', async () => {
        const w = await drawWorld();
        await limitsSvc.updateLimits(w.prisma, { adminId: 5, body: { drawEntryCapPerCustomer: 2 } });
        for (let k = 0; k < 6; k += 1) w.order(DEE, `2026-12-${String(8 + (k % 5)).padStart(2, '0')}T11:00:00Z`);
        [OWNER, STAFF, SHARER].forEach((u) => w.order(u, '2026-12-09T10:00:00Z'));
        const { draw } = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        const dee = draw.entries.find((e) => e.userId === DEE);
        expect(dee).toMatchObject({ orders: 10, entries: 2 });
        for (const u of [OWNER, STAFF, SHARER]) expect(draw.entries.find((e) => e.userId === u)).toMatchObject({ excluded: expect.any(String) });
        expect(draw.winners.map((x) => x.userId)).not.toEqual(expect.arrayContaining([OWNER]));
        expect(draw.winners.every((x) => ![OWNER, STAFF, SHARER].includes(x.userId))).toBe(true);
    });

    test('a recent winner sits out (cool-off) and a monthly win cap across stores applies', async () => {
        const w = await drawWorld({ winners: 1 });
        // Ana won this store's draw four days before the week closed; Ben has already won twice elsewhere this month.
        w.prisma.tables.storeRewardGrant.push({ id: 'g-old', programId: 'p', businessProfileId: BIZ, userId: ANA, rewardId: 'r', source: 'DRAW', idempotencyKey: 'old-1', programVersion: 1, faceValueCedi: '5.00', status: 'AVAILABLE', grantedAt: new Date('2026-12-10T00:00:00Z'), expiresAt: new Date('2026-12-20T00:00:00Z'), createdAt: new Date() });
        for (const n of [1, 2]) w.prisma.tables.storeRewardGrant.push({ id: `g-m${n}`, programId: 'p', businessProfileId: 'biz-2', userId: BEN, rewardId: 'r', source: 'DRAW', idempotencyKey: `m-${n}`, programVersion: 1, faceValueCedi: '5.00', status: 'AVAILABLE', grantedAt: new Date('2026-12-01T00:00:00Z'), expiresAt: new Date('2026-12-20T00:00:00Z'), createdAt: new Date() });
        const { draw } = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        expect(draw.entries.find((e) => e.userId === ANA).excluded).toBe('COOL_OFF');
        expect(draw.entries.find((e) => e.userId === BEN).excluded).toBe('MONTHLY_CAP');
        expect([CY, DEE]).toContain(draw.winners[0].userId);
    });

    test('the draw is skipped, with the reason on record, when the budget cannot cover a prize or nobody entered', async () => {
        const low = await drawWorld({ budget: '5.00' });
        const a = await drawSvc.runWeeklyDraw(low.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        expect(a.draw).toMatchObject({ status: 'SKIPPED', skipReason: 'BUDGET_TOO_LOW', winners: [] });
        expect(low.prisma.tables.storeRewardGrant.filter((g) => g.source === 'DRAW')).toHaveLength(0);
        expect(low.prisma.tables.storeRewardEvent.some((e) => e.type === 'DRAW_SKIPPED')).toBe(true);

        const quiet = world();
        await configured(quiet, { rewardBody: { drawPrize: true } });
        await programSvc.saveProgram(quiet.prisma, { businessProfileId: BIZ, actorUserId: OWNER, body: { drawEnabled: true, drawWeeklyBudgetCedi: '30.00' } });
        const b = await drawSvc.runWeeklyDraw(quiet.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        expect(b.draw).toMatchObject({ status: 'SKIPPED', skipReason: 'NO_ENTRIES' });
    });

    test('winners never exceed the business budget, the business setting or the platform maximum', async () => {
        const w = await drawWorld({ budget: '30.00', winners: 3 });
        const { draw } = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        expect(draw.winners).toHaveLength(3);
        expect(draw.spentCedi).toBe('30.00');
        const w2 = await drawWorld({ budget: '30.00', winners: 3 });
        await limitsSvc.updateLimits(w2.prisma, { adminId: 5, body: { maxDrawWinnersPerWeek: 1 } });
        const again = await drawSvc.runWeeklyDraw(w2.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        expect(again.draw.winners).toHaveLength(1);
    });

    test('a customer sees only their own entries, and a winner is named by username only if they opted in', async () => {
        const w = await drawWorld({ winners: 1 });
        const { draw } = await drawSvc.runWeeklyDraw(w.prisma, { businessProfileId: BIZ, seed: 's', now: NOW });
        const winner = draw.winners[0].userId;
        const loser = [ANA, BEN, CY, DEE].find((u) => u !== winner);
        let seen = await drawSvc.getCustomerDrawStatus(w.prisma, { userId: loser, businessProfileId: BIZ, now: NOW });
        expect(seen).toMatchObject({ drawActive: true, weekKey: '2026-12-14', lastDraw: { youWon: false, winnersDrawn: 1, namedWinners: [] } });
        expect(JSON.stringify(seen)).not.toMatch(/entries"?:\s*\[/);
        const mine = await drawSvc.getCustomerDrawStatus(w.prisma, { userId: winner, businessProfileId: BIZ, now: NOW });
        expect(mine.lastDraw.youWon).toBe(true);
        w.prisma.tables.storeRewardPreference.push({ userId: winner, nameInDraw: true, notify: true, updatedAt: new Date() });
        seen = await drawSvc.getCustomerDrawStatus(w.prisma, { userId: loser, businessProfileId: BIZ, now: NOW });
        expect(seen.lastDraw.namedWinners).toHaveLength(1);
        expect(seen.lastDraw.namedWinners[0]).toMatch(/^(ana|ben|cy|dee)$/);
    });

    test('draw entry counts for the open week are the caller\'s own, null when excluded', async () => {
        const w = await drawWorld();
        w.order(ANA, '2026-12-15T10:00:00Z');
        expect(await drawSvc.getCustomerDrawStatus(w.prisma, { userId: ANA, businessProfileId: BIZ, now: NOW })).toMatchObject({ myEntries: 1, excluded: null });
        expect(await drawSvc.getCustomerDrawStatus(w.prisma, { userId: OWNER, businessProfileId: BIZ, now: NOW })).toMatchObject({ myEntries: null, excluded: 'OWNER' });
    });
});
