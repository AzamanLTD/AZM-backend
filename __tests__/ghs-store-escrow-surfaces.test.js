// =============================================================================
// Cedi store checkout, phase 1 — the surfaces around the cedi escrow:
//   • POST /api/escrow/fund answers the typed refusals (503 kill switch,
//     400 short cedi wallet, 422 funding source) and says "GHS" for a cedi escrow;
//   • the kill switch and the cedi fee are set through PUT /api/admin/settings,
//     validated and audited;
//   • the store escrow fee falls back to the schema default 0.005 everywhere.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/businessOrderService', () => ({ updateOrderStatusFromEscrow: jest.fn(async () => null) }));
jest.mock('../services/bizNotificationService', () => ({ notifyOrderEvent: jest.fn(async () => ({})) }));
jest.mock('../utils/audit', () => ({ audit: jest.fn(async () => undefined) }));

const fs = require('fs');
const path = require('path');
const { makeDb, D } = require('./helpers/ghsEscrowPrismaFake');
const ledger = require('../services/ledgerService');
const escrowService = require('../services/escrowService');
const escrowController = require('../controllers/escrowController');
const adminSettings = require('../controllers/adminSettingsController');
const { GHS_WALLET_CODE } = require('../src/services/nativeGhsWalletService');

afterEach(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); });

const BUYER = 10;
const MERCHANT = 20;

function res() {
    const r = { locals: {} };
    r.status = jest.fn(() => r);
    r.json = jest.fn(() => r);
    return r;
}

async function world({ enabled = true, wallet = '100.00' } = {}) {
    const db = makeDb({
        user: [
            { id: BUYER, nativeGhsBalance: D(0), username: 'ama' },
            { id: MERCHANT, nativeGhsBalance: D(0), username: 'kofi' },
        ],
        globalSettings: [{ id: 1, nativeGhsPurchaseEnabled: true, smartEscrowFeePct: D('0.005'), escrowDraftExpiryHours: 24, escrowFundedExpiryDays: 30 }],
        ticket: [{ id: 'tk-1', creatorId: BUYER, counterpartyId: MERCHANT }],
        ticketMessage: [],
    });
    db.ticketMessage = { create: jest.fn(async ({ data }) => ({ id: 'm-1', ...data })) };
    db.ticket.update = jest.fn(async () => ({}));
    await db.$transaction(async (tx) => {
        await tx.user.update({ where: { id: BUYER }, data: { nativeGhsBalance: { increment: D(wallet) } } });
        await ledger.post(tx, {
            idempotencyKey: 'seed', entryType: 'DEPOSIT', description: 'seed', userId: BUYER,
            lines: [{ account: 'fiat:momo:ghs', debit: wallet }, { account: GHS_WALLET_CODE(BUYER), credit: wallet }],
        });
    });
    const escrow = await escrowService.createGhsEscrow(db, { ticketId: 'tk-1', payerId: BUYER, payeeId: MERCHANT, amountGhs: '40.00' });
    db.globalSettings.rows[0].nativeGhsPurchaseEnabled = enabled;
    return { db, escrow };
}

const fundReq = (db, escrowId, body = {}) => ({
    app: { get: (k) => (k === 'prisma' ? db : null) },
    user: { id: BUYER, username: 'ama' },
    body: { escrowId, ...body },
    get: () => null,
    ip: '127.0.0.1',
});

describe('POST /api/escrow/fund on a cedi escrow', () => {
    test('funds from the cedi wallet and says GHS in the deal room', async () => {
        const { db, escrow } = await world();
        const r = res();
        await escrowController.fundEscrow(fundReq(db, escrow.id), r);
        expect(r.status).toHaveBeenCalledWith(200);
        expect(r.json.mock.calls[0][0].escrow).toEqual(expect.objectContaining({ status: 'FUNDED', currency: 'GHS', fundingSource: 'GHS_WALLET' }));
        expect(db.ticketMessage.create.mock.calls[0][0].data.content).toContain('GHS 40.00 is now locked');
    });

    test('kill switch off: 503 NATIVE_GHS_PURCHASE_DISABLED, nothing charged', async () => {
        const { db, escrow } = await world({ enabled: false });
        const r = res();
        await escrowController.fundEscrow(fundReq(db, escrow.id), r);
        expect(r.status).toHaveBeenCalledWith(503);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'NATIVE_GHS_PURCHASE_DISABLED' }));
        expect(D(db.user.rows[0].nativeGhsBalance).toFixed(2)).toBe('100.00');
    });

    test('a short cedi wallet: 400 GHS_INSUFFICIENT_BALANCE', async () => {
        const { db, escrow } = await world({ wallet: '10.00' });
        const r = res();
        await escrowController.fundEscrow(fundReq(db, escrow.id), r);
        expect(r.status).toHaveBeenCalledWith(400);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'GHS_INSUFFICIENT_BALANCE' }));
    });

    test('USDC_CONVERTED: 422 FUNDING_SOURCE_NOT_AVAILABLE', async () => {
        const { db, escrow } = await world();
        const r = res();
        await escrowController.fundEscrow(fundReq(db, escrow.id, { fundingSource: 'USDC_CONVERTED' }), r);
        expect(r.status).toHaveBeenCalledWith(422);
        expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'FUNDING_SOURCE_NOT_AVAILABLE' }));
    });

    test('the fund body schema accepts the two known sources only', () => {
        const { fundEscrowSchema } = require('../services/validation/financialSchemas');
        const id = '0b8f8a1e-2c1d-4a9e-9c0e-1f2a3b4c5d6e';
        expect(fundEscrowSchema.safeParse({ escrowId: id }).success).toBe(true);
        expect(fundEscrowSchema.safeParse({ escrowId: id, fundingSource: 'GHS_WALLET' }).success).toBe(true);
        expect(fundEscrowSchema.safeParse({ escrowId: id, fundingSource: 'USDC_CONVERTED' }).success).toBe(true);
        expect(fundEscrowSchema.safeParse({ escrowId: id, fundingSource: 'CARD' }).success).toBe(false);
    });
});

describe('admin settings: the kill switch and the cedi fee', () => {
    function adminDb(current = {}) {
        const settings = { id: 1, smartEscrowFeePct: D('0.005'), nativeGhsPurchaseEnabled: false, smartEscrowFeePctGhs: null, ...current };
        const prisma = {
            globalSettings: {
                findUnique: jest.fn(async () => settings),
                create: jest.fn(),
                update: jest.fn((args) => args),
            },
            adminSettingsAuditLog: { create: jest.fn((args) => args) },
            $transaction: jest.fn(async (ops) => ops),
        };
        return prisma;
    }
    const put = async (prisma, body) => {
        const r = res();
        await adminSettings.updateSettings({ app: { get: () => prisma }, user: { id: 7, username: 'admin' }, body }, r);
        return r;
    };

    test('GET shows the switch (off by default) and the cedi fee (null = follows USDC)', async () => {
        const prisma = adminDb();
        const r = res();
        await adminSettings.getSettings({ app: { get: () => prisma } }, r);
        expect(r.json.mock.calls[0][0].settings).toEqual(expect.objectContaining({ nativeGhsPurchaseEnabled: false, smartEscrowFeePctGhs: null }));
    });

    test('turning the switch on is written with an audit row of old → new', async () => {
        const prisma = adminDb();
        const r = await put(prisma, { nativeGhsPurchaseEnabled: true });
        expect(r.status).toHaveBeenCalledWith(200);
        expect(prisma.globalSettings.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { nativeGhsPurchaseEnabled: true } });
        expect(prisma.adminSettingsAuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({ action: 'UPDATE_SETTINGS', changes: { nativeGhsPurchaseEnabled: { old: false, new: true } } }),
        }));
    });

    test.each([['true'], [1], [null]])('the switch refuses %p', async (v) => {
        const prisma = adminDb();
        const r = await put(prisma, { nativeGhsPurchaseEnabled: v });
        expect(r.status).toHaveBeenCalledWith(400);
        expect(prisma.globalSettings.update).not.toHaveBeenCalled();
    });

    test('the cedi fee: set, cleared with null, and bounded 0..1', async () => {
        let prisma = adminDb();
        expect((await put(prisma, { smartEscrowFeePctGhs: 0.0075 })).status).toHaveBeenCalledWith(200);
        expect(prisma.globalSettings.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { smartEscrowFeePctGhs: 0.0075 } });

        prisma = adminDb({ smartEscrowFeePctGhs: D('0.0075') });
        expect((await put(prisma, { smartEscrowFeePctGhs: null })).status).toHaveBeenCalledWith(200);
        expect(prisma.globalSettings.update).toHaveBeenCalledWith({ where: { id: 1 }, data: { smartEscrowFeePctGhs: null } });

        for (const bad of [-0.01, 1.5, 'abc']) {
            prisma = adminDb();
            expect((await put(prisma, { smartEscrowFeePctGhs: bad })).status).toHaveBeenCalledWith(400);
        }
    });
});

describe('the store escrow fee fallback is the schema default 0.005 everywhere', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

    test('the schema default and the service constant agree', () => {
        expect(read('prisma/schema.prisma')).toMatch(/smartEscrowFeePct\s+Decimal @default\(0\.005\)/);
        expect(escrowService.SMART_ESCROW_FEE_PCT_DEFAULT).toBe(0.005);
    });

    test('routes/storefrontRoutes.js falls back to the service constant, not 1%', () => {
        const src = read('routes/storefrontRoutes.js');
        expect(src).toContain('SMART_ESCROW_FEE_PCT_DEFAULT');
        expect(src).not.toMatch(/:\s*0\.01;\s*\/\/\s*fallback 1%/);
        expect(src).not.toMatch(/Decimal\('0\.01'\)/);
        expect(src).not.toMatch(/feePct\s*=\s*0\.01;/);
    });

    // The checkout boundary no longer re-prices a committed order, so it sets
    // no escrow fee of its own: the fee is written once, in the cart
    // checkout's transaction above.
    test('routes/storefrontCheckoutIntegrityRoutes.js sets no escrow fee of its own', () => {
        const src = read('routes/storefrontCheckoutIntegrityRoutes.js');
        expect(src).not.toMatch(/feeUsdc|smartEscrowFeePct|0\.01/);
    });
});
