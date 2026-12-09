'use strict';

/**
 * THE COUNTER TILL (shop stage 5), without a database:
 *   • the two admin switches (posCashTillEnabled, tillQrPayEnabled) read and
 *     save as real booleans, audited;
 *   • which ways to pay a till offers, and why one is off (platform, admin,
 *     business), and that a cash sale is refused with POS_CASH_OFF before
 *     anything is written;
 *   • a QR sale is refused with POS_QR_OFF before anything is written, and
 *     needs an idempotency key;
 *   • the SHOP_CASHIER template, and the restaurant CASHIER unchanged;
 *   • the till-pay error answers.
 * The whole QR payment against PostgreSQL is __tests__/till-qr-pay.pg.test.js.
 */

const { PosOrderService } = require('../services/businessOS/posOrderService');
const { resolveTill, WHY } = require('../services/businessOS/tillSettings');
const { TillQrSaleService, applyTillQrErrorResponse, statusOf } = require('../services/businessOS/tillQrSaleService');

const resOf = () => ({
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
});

const settingsReader = (flags) => jest.fn(async ({ select }) => {
    const field = Object.keys(select)[0];
    return { [field]: flags[field] === true };
});

/** A client with the cedi schema installed, these flags, and this businessMeta. */
const clientWith = ({ flags = {}, meta = null, tx = null } = {}) => ({
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: 4 }]),
    globalSettings: { findUnique: settingsReader(flags) },
    businessProfile: { findUnique: jest.fn().mockResolvedValue({ businessMeta: meta }) },
    businessOrder: { findFirst: jest.fn().mockResolvedValue(null) },
    tillQrSale: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    $transaction: jest.fn(async (fn) => fn(tx || {})),
});

describe('the admin switches', () => {
    const ctrl = require('../controllers/adminSettingsController');
    const prismaWith = (settings) => {
        const writes = [];
        const prisma = {
            globalSettings: {
                findUnique: async () => settings,
                create: async () => settings,
                update: async (args) => { writes.push(args.data); return { ...settings, ...args.data }; },
            },
            adminSettingsAuditLog: { create: async (args) => { writes.push({ audit: args.data }); return args.data; } },
            $transaction: async (ops) => Promise.all(ops),
        };
        return { prisma, writes };
    };
    const req = (prisma, body = {}) => ({ app: { get: () => prisma }, user: { id: 7, username: 'admin' }, body });

    test.each(['posCashTillEnabled', 'tillQrPayEnabled'])('GET reports %s, off unless turned on', async (field) => {
        for (const [stored, shown] of [[undefined, false], [false, false], [true, true]]) {
            const { prisma } = prismaWith({ id: 1, [field]: stored, smartEscrowFeePct: 0.02 });
            const res = resOf();
            await ctrl.getSettings(req(prisma), res);
            expect(res.statusCode).toBe(200);
            expect(res.body.settings[field]).toBe(shown);
        }
    });

    test.each(['posCashTillEnabled', 'tillQrPayEnabled'])('PUT saves %s as a real boolean only, with an audit row', async (field) => {
        const { prisma, writes } = prismaWith({ id: 1, [field]: false });
        for (const bad of ['true', 1, null]) {
            const res = resOf();
            await ctrl.updateSettings(req(prisma, { [field]: bad }), res);
            expect(res.statusCode).toBe(400);
        }
        expect(writes).toHaveLength(0);

        const ok = resOf();
        await ctrl.updateSettings(req(prisma, { [field]: true }), ok);
        expect(ok.statusCode).toBe(200);
        expect(ok.body.settings).toEqual({ [field]: true });
        expect(writes[0]).toEqual({ [field]: true });
        expect(writes[1].audit.changes).toEqual({ [field]: { old: false, new: true } });
    });
});

describe('which ways to pay a till offers', () => {
    const ALL_ON = { posCashTillEnabled: true, tillQrPayEnabled: true, nativeGhsPurchaseEnabled: true };

    test.each([
        ['everything on', ALL_ON, null, ['CASH', 'AZAMAN_QR'], { cash: null, qr: null }],
        ['cash off by the platform', { ...ALL_ON, posCashTillEnabled: false }, null, ['AZAMAN_QR'], { cash: WHY.OFF_PLATFORM, qr: null }],
        ['QR off by the platform', { ...ALL_ON, tillQrPayEnabled: false }, null, ['CASH'], { cash: null, qr: WHY.OFF_PLATFORM }],
        ['cedi purchases off, so QR cannot be paid', { ...ALL_ON, nativeGhsPurchaseEnabled: false }, null, ['CASH'], { cash: null, qr: WHY.OFF_PLATFORM }],
        ['cash stopped by an admin for this business', ALL_ON, { adminTill: { cashAllowed: false } }, ['AZAMAN_QR'], { cash: WHY.OFF_ADMIN, qr: null }],
        ['an admin allowing cash again', ALL_ON, { adminTill: { cashAllowed: true } }, ['CASH', 'AZAMAN_QR'], { cash: null, qr: null }],
        ['the business turned both off', ALL_ON, { till: { cash: false, qr: false } }, [], { cash: WHY.OFF_BUSINESS, qr: WHY.OFF_BUSINESS }],
        ['the platform wins over the business', { ...ALL_ON, posCashTillEnabled: false }, { till: { cash: false } }, ['AZAMAN_QR'], { cash: WHY.OFF_PLATFORM, qr: null }],
        ['the admin wins over the business', ALL_ON, { adminTill: { cashAllowed: false }, till: { cash: false } }, ['AZAMAN_QR'], { cash: WHY.OFF_ADMIN, qr: null }],
        ['a businessMeta that is not an object', ALL_ON, ['junk'], ['CASH', 'AZAMAN_QR'], { cash: null, qr: null }],
    ])('%s', async (_, flags, meta, methods, why) => {
        const prisma = clientWith({ flags, meta });
        const settlement = await new PosOrderService(prisma).getSettlement('biz-1');
        expect(settlement).toEqual({ available: methods.length > 0, currency: 'GHS', methods, why });
        expect(prisma.businessProfile.findUnique).toHaveBeenCalledWith({ where: { id: 'biz-1' }, select: { businessMeta: true } });
    });

    test('settings and allowed: the business\'s own choice, and what Azaman permits', async () => {
        const till = await resolveTill(clientWith({ flags: ALL_ON, meta: { adminTill: { cashAllowed: false }, till: { qr: false } } }), 'biz-1');
        expect(till.settings).toEqual({ cash: true, qr: false });
        expect(till.allowed).toEqual({ cash: false, qr: true });
    });

    test('a settings read that fails reads as off, never on', async () => {
        const prisma = clientWith({ flags: ALL_ON });
        prisma.globalSettings.findUnique = jest.fn().mockRejectedValue(new Error('column does not exist'));
        const settlement = await new PosOrderService(prisma).getSettlement('biz-1');
        expect(settlement).toMatchObject({ available: false, methods: [] });
    });

    test.each([
        ['an admin', { adminTill: { cashAllowed: false } }, WHY.OFF_ADMIN],
        ['the business', { till: { cash: false } }, WHY.OFF_BUSINESS],
    ])('a cash sale stopped by %s is refused with POS_CASH_OFF before anything is written', async (_, meta, why) => {
        const tx = { businessOrder: { create: jest.fn() }, businessLedgerEntry: { create: jest.fn() } };
        const prisma = clientWith({ flags: ALL_ON, meta, tx });
        await expect(new PosOrderService(prisma).createOrder({
            businessProfileId: 'biz-1', actorId: 7, items: [{ productId: 'p1', quantity: 1 }],
            paymentMethod: 'CASH', cashGiven: '10.00', idempotencyKey: 'k-1',
        })).rejects.toMatchObject({ code: 'POS_CASH_OFF', statusCode: 409, details: { why } });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.businessOrder.create).not.toHaveBeenCalled();
    });
});

describe('a QR sale', () => {
    const ON = { posCashTillEnabled: false, tillQrPayEnabled: true, nativeGhsPurchaseEnabled: true };
    const body = { businessProfileId: 'biz-1', actorId: 7, items: [{ productId: 'p1', quantity: 1 }], idempotencyKey: 'qr-1' };

    test.each([
        ['the platform', { ...ON, tillQrPayEnabled: false }, null, WHY.OFF_PLATFORM],
        ['cedi purchases being off', { ...ON, nativeGhsPurchaseEnabled: false }, null, WHY.OFF_PLATFORM],
        ['the business', ON, { till: { qr: false } }, WHY.OFF_BUSINESS],
    ])('switched off by %s is refused with POS_QR_OFF, nothing written', async (_, flags, meta, why) => {
        const prisma = clientWith({ flags, meta });
        await expect(new TillQrSaleService(prisma).createSale(body)).rejects.toMatchObject({ code: 'POS_QR_OFF', statusCode: 409, details: { why } });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.tillQrSale.create).not.toHaveBeenCalled();
    });

    test.each([
        ['no idempotency key', { idempotencyKey: undefined }],
        ['a key with a space', { idempotencyKey: 'a b' }],
        ['no items', { items: [] }],
        ['a quantity of 0', { items: [{ productId: 'p1', quantity: 0 }] }],
        ['a variant', { items: [{ productId: 'p1', quantity: 1, variant: 'Large' }] }],
    ])('with %s is refused before anything is read', async (_, patch) => {
        const prisma = clientWith({ flags: ON });
        await expect(new TillQrSaleService(prisma).createSale({ ...body, ...patch })).rejects.toBeTruthy();
        expect(prisma.tillQrSale.findUnique).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('a waiting sale past its expiry reads as EXPIRED', () => {
        const past = new Date(Date.now() - 1000);
        const future = new Date(Date.now() + 60000);
        expect(statusOf({ status: 'WAITING', expiresAt: past })).toBe('EXPIRED');
        expect(statusOf({ status: 'WAITING', expiresAt: future })).toBe('WAITING');
        expect(statusOf({ status: 'PAID', expiresAt: past })).toBe('PAID');
    });

    test('a token that is not one of ours is a 404 before any query', async () => {
        const prisma = clientWith({ flags: ON });
        await expect(new TillQrSaleService(prisma).readForCustomer({ token: '../../etc' })).rejects.toMatchObject({ code: 'TILL_SALE_NOT_FOUND', statusCode: 404 });
        expect(prisma.tillQrSale.findUnique).not.toHaveBeenCalled();
    });

    test('the till-pay error answers keep the wallet\'s own codes and hide everything else', () => {
        const short = Object.assign(new Error('Insufficient cedi balance.'), { code: 'GHS_INSUFFICIENT_BALANCE', details: { requiredGhs: '10.05', availableGhs: '2.00' } });
        let res = resOf();
        applyTillQrErrorResponse(res, short);
        expect(res.statusCode).toBe(400);
        expect(res.body).toMatchObject({ success: false, code: 'GHS_INSUFFICIENT_BALANCE', requiredGhs: '10.05', availableGhs: '2.00' });

        res = resOf();
        applyTillQrErrorResponse(res, new Error('connection to 10.0.0.5 refused'));
        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res.body)).not.toMatch(/10\.0\.0\.5/);
    });
});

describe('the shop cashier', () => {
    const { ROLE_TEMPLATES, EMPLOYEE_ROLE_TEMPLATES, ALL_KEYS } = require('../config/permissionTemplates');

    test('rings up and scans; no refunds, no settings, no stock changes', () => {
        const perms = ROLE_TEMPLATES.SHOP_CASHIER.permissions;
        expect(perms).toEqual(expect.arrayContaining(['orders.view', 'orders.manage', 'retail.view']));
        for (const p of perms) expect(ALL_KEYS).toContain(p);
        for (const p of ['orders.refund', 'settings.manage', 'retail.manage', 'storefront.manage']) expect(perms).not.toContain(p);
    });

    test('the restaurant cashier is unchanged', () => {
        expect(ROLE_TEMPLATES.CASHIER.permissions).toEqual([
            'shifts.view', 'restaurant.menu.view', 'restaurant.dinein.manage', 'restaurant.kitchen.view',
            'orders.view', 'orders.manage', 'invoices.view', 'notifications.view',
        ]);
        expect(EMPLOYEE_ROLE_TEMPLATES.CASHIER.permissions).toContain('restaurant.dinein.manage');
    });
});
