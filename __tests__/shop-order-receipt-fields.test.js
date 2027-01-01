// =============================================================================
// What a customer's shop order carries so a shared receipt can be drawn:
//   - the store's colour (store.accentColor), null when the store never chose
//     one, never a made-up default;
//   - each line's cedi price (unitPriceGhs, lineTotalGhs) as exact 2dp text,
//     null when unknown, and null on a USDC-kept order (no conversion, no USDC);
//   - nothing merchant-private: no cost, no USDC figures, no staff fields, no
//     other profile column; and staff reads of the same order are unchanged.
// A stand-in database answers; the real service builds the views.
// =============================================================================
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({ resolveBusinessContext: jest.fn(), resolvePermissions: jest.fn() }));

const service = require('../services/shopFulfilmentService');

beforeAll(() => { process.env.PICKUP_CODE_SECRET = 'unit-secret'; });

const profileRow = (over = {}) => ({
    id: 'biz-1', businessName: 'Ama Stores', adAccentColor: '#1E6FD9',
    // Columns that must never reach the customer if a select ever widens:
    kybStatus: 'APPROVED', stakeBalance: '12', businessMeta: { secret: 1 }, ...over,
});
const orderRow = (over = {}) => ({
    id: 'ord-1', orderRef: 'ORD-1', title: 'Order', status: 'PAID', escrowId: 'esc-1', currency: 'GHS', amountGhs: '47.50',
    customerId: 7, businessProfileId: 'biz-1', fulfilment: 'PICKUP', paymentMode: 'ESCROW', pickupCodeVersion: 0,
    pickupLockedAt: null, shopStage: null, shopStageAt: null, deliveryAddress: null, deliveryNotes: null, customerNotes: null,
    createdAt: new Date('2026-12-13T10:00:00Z'),
    items: [
        { id: 'i1', name: 'Rice', quantity: 2, productId: 'p1', unitPriceGhs: '12.5', lineTotalGhs: '25', unitPrice: '1.1', lineTotal: '2.2' },
        { id: 'i2', name: 'Bag', quantity: 1, productId: 'p2', unitPriceGhs: '22.50', lineTotalGhs: '22.50', unitPrice: '2', lineTotal: '2' },
    ],
    customer: { id: 7, displayName: 'Kofi' },
    businessProfile: profileRow(),
    ...over,
});
const prismaWith = (rows) => ({
    businessOrder: {
        findFirst: jest.fn(async () => rows[0] || null),
        findMany: jest.fn(async () => rows),
    },
    // What an order answer also reads: its payment, its receipt, its branches
    // and the names of the people who moved it. None of them here.
    outsidePayment: { findMany: jest.fn(async () => []) },
    shopReceipt: { findMany: jest.fn(async () => []) },
    businessLocation: { groupBy: jest.fn(async () => []), findMany: jest.fn(async () => []) },
    user: { findMany: jest.fn(async () => []) },
});

describe('the customer order read', () => {
    test('carries the store colour and each line in cedis, as exact text', async () => {
        const out = await service.customerOrder(prismaWith([orderRow()]), { userId: 7, orderId: 'ord-1' });
        expect(out.store).toEqual({ id: 'biz-1', name: 'Ama Stores', accentColor: '#1E6FD9' });
        expect(out.items).toEqual([
            { id: 'i1', name: 'Rice', quantity: 2, productId: 'p1', options: [], imageUrl: null, unitPriceGhs: '12.50', lineTotalGhs: '25.00' },
            { id: 'i2', name: 'Bag', quantity: 1, productId: 'p2', options: [], imageUrl: null, unitPriceGhs: '22.50', lineTotalGhs: '22.50' },
        ]);
        expect(out.amount).toBe('47.50');
    });

    test('a store with no colour gives null, not a default', async () => {
        const out = await service.customerOrder(prismaWith([orderRow({ businessProfile: profileRow({ adAccentColor: null }) })]), { userId: 7, orderId: 'ord-1' });
        expect(out.store.accentColor).toBeNull();
    });

    test('a line with no cedi price is null, never 0', async () => {
        const out = await service.customerOrder(prismaWith([orderRow({
            items: [{ id: 'i1', name: 'Rice', quantity: 1, productId: 'p1', unitPriceGhs: null, lineTotalGhs: null }],
        })]), { userId: 7, orderId: 'ord-1' });
        expect(out.items[0].unitPriceGhs).toBeNull();
        expect(out.items[0].lineTotalGhs).toBeNull();
    });

    test('a USDC-kept order shows no line prices at all: nothing converted, no USDC', async () => {
        const out = await service.customerOrder(prismaWith([orderRow({
            currency: 'USDC', amountGhs: null,
            items: [{ id: 'i1', name: 'Rice', quantity: 1, productId: 'p1', unitPriceGhs: '12.50', lineTotalGhs: '12.50', unitPrice: '1', lineTotal: '1' }],
        })]), { userId: 7, orderId: 'ord-1' });
        expect(out.items[0].unitPriceGhs).toBeNull();
        expect(out.items[0].lineTotalGhs).toBeNull();
        expect(out.currency).toBeNull();
        expect(out.amount).toBeNull();
    });

    test('the list read carries the same fields', async () => {
        const [first] = await service.customerOrders(prismaWith([orderRow()]), { userId: 7 });
        expect(first.store.accentColor).toBe('#1E6FD9');
        expect(first.items[0].lineTotalGhs).toBe('25.00');
    });

    test('asks the database for the colour, the testing mark and the line prices, and for no other profile column', async () => {
        const prisma = prismaWith([orderRow()]);
        await service.customerOrder(prisma, { userId: 7, orderId: 'ord-1' });
        const { select } = prisma.businessOrder.findFirst.mock.calls[0][0];
        expect(select.businessProfile.select).toEqual({ id: true, businessName: true, isTesting: true, adAccentColor: true });
        expect(select.items.select.unitPriceGhs).toBe(true);
        expect(select.items.select.lineTotalGhs).toBe(true);
        expect(select.items.select.unitPrice).toBeUndefined();
        expect(select.items.select.lineTotal).toBeUndefined();
    });

    test('nothing merchant-private or USDC goes out, even if a row carries it', async () => {
        const out = await service.customerOrder(prismaWith([orderRow()]), { userId: 7, orderId: 'ord-1' });
        const text = JSON.stringify(out);
        for (const leak of ['kybStatus', 'stakeBalance', 'businessMeta', 'unitPrice"', 'lineTotal"', 'customer"', 'nextStages', 'canHandOver']) {
            expect(text).not.toContain(leak);
        }
        expect(Object.keys(out.store).sort()).toEqual(['accentColor', 'id', 'name']);
        expect(Object.keys(out.items[0]).sort()).toEqual(['id', 'imageUrl', 'lineTotalGhs', 'name', 'options', 'productId', 'quantity', 'unitPriceGhs']);
    });
});

// A line also says its size (options) and shows its picture since the shop asked
// to see what it packs; prices and the colour still stay out of the staff list.
describe('staff reads of the same order', () => {
    const destination = {
        deliveryAddress: { line1: 'Delivery lane', phone: '0244123456', landmark: 'Private gate' },
        deliveryNotes: 'Use gate four', customerNotes: 'Call the side entrance',
    };

    test.each([
        ['PAID', 'HANDED_OVER'], ['COMPLETED', null], ['CANCELLED', 'PACKED'],
        ['REFUNDED', 'OUT_FOR_DELIVERY'], ['EXPIRED', null],
    ])('closed delivery %s / %s leaves contact details on the customer receipt only', async (status, shopStage) => {
        const prisma = prismaWith([orderRow({ ...destination, fulfilment: 'DELIVERY', status, shopStage })]);
        const [summary] = await service.listStaffOrders(prisma, { businessProfileId: 'biz-1', view: 'done' });
        const details = await service.staffOrder(prisma, { businessProfileId: 'biz-1', orderId: 'ord-1' });
        for (const row of [summary, details]) {
            expect(row).toMatchObject({ deliveryAddress: null, deliveryNotes: null, customerNotes: null, amount: '47.50' });
            expect(JSON.stringify(row)).not.toMatch(/Delivery lane|0244123456|Private gate|Use gate four|Call the side entrance/);
        }
        expect(await service.customerOrder(prisma, { userId: 7, orderId: 'ord-1' })).toMatchObject(destination);
    });

    test('staff can still reach the destination of an active delivery', async () => {
        const prisma = prismaWith([orderRow({ ...destination, fulfilment: 'DELIVERY', shopStage: 'OUT_FOR_DELIVERY' })]);
        expect(await service.staffOrder(prisma, { businessProfileId: 'biz-1', orderId: 'ord-1' })).toMatchObject(destination);
    });

    test('the staff list says what to pack, with no prices and no colour', async () => {
        const prisma = prismaWith([orderRow()]);
        const out = await service.listStaffOrders(prisma, { businessProfileId: 'biz-1' });
        expect(Object.keys(out[0].items[0]).sort()).toEqual(['id', 'imageUrl', 'name', 'options', 'productId', 'quantity']);
        expect(JSON.stringify(out[0])).not.toContain('accentColor');
    });
});

describe('the selected columns exist in the schema', () => {
    // Read from prisma/schema.prisma itself (a generated client may be older).
    const modelBlock = (name) => {
        const text = require('fs').readFileSync(require('path').join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
        const start = text.indexOf(`model ${name} {`);
        return text.slice(start, text.indexOf('\n}', start));
    };
    test('BusinessProfile.adAccentColor and the cedi line columns of BusinessOrderItem', () => {
        expect(modelBlock('BusinessProfile')).toMatch(/^\s+adAccentColor\s+String\?/m);
        expect(modelBlock('BusinessOrderItem')).toMatch(/^\s+unitPriceGhs\s+Decimal\?/m);
        expect(modelBlock('BusinessOrderItem')).toMatch(/^\s+lineTotalGhs\s+Decimal\?/m);
    });
});
