// A new line's kitchen ticket (services/businessOS/kitchenRoutingService.js)
// has its own tests (kitchen-routing.unit.test.js, kitchen-routing.pg.test.js).
jest.mock('../services/businessOS/kitchenRoutingService', () => ({
    ...jest.requireActual('../services/businessOS/kitchenRoutingService'),
    ticketForTabLine: jest.fn(async () => 'kitchen-ticket-1'),
    announce: jest.fn(async () => []),
}));

/**
 * Walk-in dine-in tabs and tab kitchen tickets: the guards that hold before
 * any database row is touched. The full flow on real PostgreSQL is in
 * dine-in-walk-in-tab.pg.test.js.
 */
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const DineInService = require('../services/marketplace/dineInService');
const dineInTabService = require('../services/dineInTabService');
const mutations = require('../services/dineInTabMutationService');
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');
const controller = require('../controllers/dineInController');

const { normalizeGuestLabel, GUEST_LABEL_MAX } = require('../services/dineInWalkIn');

const ioSpy = () => {
    const emit = jest.fn();
    const to = jest.fn(() => ({ emit }));
    return { io: { to }, to, emit };
};

// A Prisma stub whose interactive transaction runs on the same stub.
const withTx = (prisma) => Object.assign(prisma, { $transaction: jest.fn(async (fn) => fn(prisma)) });

describe('opening a walk-in tab', () => {
    const stub = () => withTx({
        user: { findUnique: jest.fn() },
        businessLocation: { findFirst: jest.fn(async () => ({ id: 'loc-1' })) },
        businessTable: { findFirst: jest.fn(async () => ({ id: 'table-1', label: 'Patio 2' })) },
        dineInTab: {
            findFirst: jest.fn(async () => null),
            create: jest.fn(async ({ data }) => ({ id: 'tab-1', items: [], ...data })),
        },
    });

    test('belongs to no customer, looks no account up, and tells no one over the socket', async () => {
        const prisma = stub();
        const { io, to } = ioSpy();
        const tab = await new DineInService(prisma, io).openTab({
            businessProfileId: 'biz-1', walkIn: true, guestLabel: ' Ama ', locationId: 'loc-1', tableId: 'table-1', currency: 'GHS',
        });
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
        // The one-open-tab-per-customer check is a customer rule.
        expect(prisma.dineInTab.findFirst).not.toHaveBeenCalled();
        expect(prisma.dineInTab.create.mock.calls[0][0].data).toMatchObject({
            businessProfileId: 'biz-1', customerId: null, guestLabel: 'Ama', status: 'OPEN', currency: 'GHS',
        });
        expect(tab.customerId).toBeNull();
        expect(to).not.toHaveBeenCalled();
    });

    test('takes the table label when no name is given, and is a cedi tab when no currency is given', async () => {
        const prisma = stub();
        await new DineInService(prisma).openTab({ businessProfileId: 'biz-1', walkIn: true, locationId: 'loc-1', tableId: 'table-1' });
        expect(prisma.dineInTab.create.mock.calls[0][0].data).toMatchObject({ guestLabel: 'Patio 2', currency: 'GHS' });
    });

    test('the portal placeholder "guest-walkin" is a walk-in, never an account lookup', async () => {
        const prisma = stub();
        await new DineInService(prisma).openTab({ businessProfileId: 'biz-1', azamanId: 'guest-walkin', guestLabel: 'Kojo' });
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
        expect(prisma.dineInTab.create.mock.calls[0][0].data).toMatchObject({ customerId: null, guestLabel: 'Kojo' });
    });

    test.each([
        ['no name and no table', { walkIn: true }, 'WALK_IN_LABEL_REQUIRED'],
        ['a blank name and no table', { walkIn: true, guestLabel: '   ' }, 'WALK_IN_LABEL_REQUIRED'],
        ['a name that is not text', { walkIn: true, guestLabel: 42 }, 'INVALID_GUEST_LABEL'],
        ['a name over the limit', { walkIn: true, guestLabel: 'x'.repeat(GUEST_LABEL_MAX + 1) }, 'INVALID_GUEST_LABEL'],
        ['a walk-in that also names a customer', { walkIn: true, azamanId: 'AZM-000000001', guestLabel: 'Ama' }, 'WALK_IN_WITH_CUSTOMER'],
        ['a walk-in tab in USDC', { walkIn: true, guestLabel: 'Ama', currency: 'usdc' }, 'WALK_IN_GHS_ONLY'],
    ])('%s is refused (%j) with its code, and nothing is written', async (_name, input, code) => {
        const prisma = stub();
        await expect(new DineInService(prisma).openTab({ businessProfileId: 'biz-1', ...input })).rejects.toMatchObject({ code });
        expect(prisma.dineInTab.create).not.toHaveBeenCalled();
    });

    test('"walkIn" must be the boolean true: a truthy string still needs a customer', async () => {
        const prisma = stub();
        await expect(new DineInService(prisma).openTab({ businessProfileId: 'biz-1', walkIn: 'yes', guestLabel: 'Ama' }))
            .rejects.toThrow('azamanId is required.');
        await expect(dineInTabService.openTab(prisma, { businessProfileId: 'biz-1', walkIn: 'true', guestLabel: 'Ama', customerAzamanId: null }))
            .rejects.toThrow('azamanId is required.');
        expect(prisma.dineInTab.create).not.toHaveBeenCalled();
    });

    test('a second tab on an occupied table is a plain conflict, not a database message', async () => {
        const prisma = stub();
        prisma.dineInTab.create.mockRejectedValue(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }));
        await expect(new DineInService(prisma).openTab({ businessProfileId: 'biz-1', walkIn: true, locationId: 'loc-1', tableId: 'table-1' }))
            .rejects.toMatchObject({ code: 'TABLE_NOT_CLEARED' });
    });

    test('labels are trimmed and inner spaces collapsed', () => {
        expect(normalizeGuestLabel('  Ama   and\tKojo ')).toBe('Ama and Kojo');
        expect(normalizeGuestLabel(null)).toBeNull();
        expect(normalizeGuestLabel('')).toBeNull();
    });
});

describe('serving and settling a walk-in tab', () => {
    const walkInTab = { id: 'tab-1', businessProfileId: 'biz-1', locationId: null, customerId: null, status: 'OPEN', currency: 'GHS' };

    test('a line is added by the staff member; with nobody named it is refused', async () => {
        const created = [];
        const prisma = withTx({
            $queryRawUnsafe: jest.fn(async () => [walkInTab]),
            dineInTabItem: { create: jest.fn(async ({ data }) => { created.push(data); return { id: 'line-1', ...data }; }) },
        });
        const { io, to } = ioSpy();
        await mutations.addItem(prisma, { tabId: 'tab-1', businessProfileId: 'biz-1', name: 'Special', priceGhs: '20.00', quantity: 1, addedBy: 7, io });
        expect(created[0]).toMatchObject({ addedBy: 7, unitPriceGhs: '20.00', lineTotalGhs: '20.00' });
        expect(to).not.toHaveBeenCalled();

        await expect(mutations.addItem(prisma, { tabId: 'tab-1', businessProfileId: 'biz-1', name: 'Special', priceGhs: '20.00', quantity: 1 }))
            .rejects.toThrow('The staff member adding the item is required.');
        expect(created).toHaveLength(1);
    });

    test('a customer cannot add to a walk-in tab', async () => {
        const prisma = withTx({ $queryRawUnsafe: jest.fn(async () => [walkInTab]), businessProduct: { findFirst: jest.fn() } });
        await expect(mutations.addCustomerItem(prisma, { tabId: 'tab-1', customerId: 9, productId: 'p-1', quantity: 1 }))
            .rejects.toThrow('Not authorized to add items to this tab.');
        expect(prisma.businessProduct.findFirst).not.toHaveBeenCalled();
    });

    test('finalizing (handing the bill to a wallet) is refused and the tab stays open', async () => {
        const prisma = withTx({
            dineInTab: { findUnique: jest.fn(async () => ({ ...walkInTab, items: [{ lineTotalGhs: '5.00', quantity: 1 }] })), updateMany: jest.fn() },
        });
        await expect(new DineInService(prisma).finalizeTab('tab-1', 'biz-1')).rejects.toMatchObject({ code: 'WALK_IN_CASH_ONLY' });
        expect(prisma.dineInTab.updateMany).not.toHaveBeenCalled();
    });

    test('no account can pay it or confirm it, and no invoice is started', async () => {
        const prisma = {
            dineInTab: { findUnique: jest.fn(async () => ({ ...walkInTab, status: 'FINALIZED', items: [{}], invoice: null })), update: jest.fn() },
            businessInvoice: { create: jest.fn() },
            $transaction: jest.fn(),
        };
        const svc = new DineInService(prisma);
        await expect(svc.confirmAndPay('tab-1', 9)).rejects.toMatchObject({ code: 'WALK_IN_CASH_ONLY' });
        await expect(svc.confirmTab('tab-1', 9)).rejects.toMatchObject({ code: 'WALK_IN_CASH_ONLY' });
        expect(prisma.businessInvoice.create).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.dineInTab.update).not.toHaveBeenCalled();
    });

    test('once paid in cash it cannot be marked defaulted', async () => {
        const prisma = { dineInTab: { findUnique: jest.fn(async () => ({ ...walkInTab, status: 'PAID' })), updateMany: jest.fn() } };
        await expect(new DineInService(prisma).cancelTab('tab-1', 'biz-1')).rejects.toThrow('Cannot cancel a tab that has been paid.');
        expect(prisma.dineInTab.updateMany).not.toHaveBeenCalled();
    });

    test('a cash close that lands between the read and the write wins over the cancel', async () => {
        // Read as OPEN, but by the time of the write it is PAID: the write
        // matches nothing and the cancel is refused.
        const prisma = { dineInTab: { findUnique: jest.fn(async () => walkInTab), updateMany: jest.fn(async () => ({ count: 0 })) } };
        await expect(new DineInService(prisma).cancelTab('tab-1', 'biz-1')).rejects.toThrow('it was closed or paid just now');
        expect(prisma.dineInTab.updateMany).toHaveBeenCalledWith({
            where: { id: 'tab-1', status: { notIn: ['CLOSED', 'PAID'] } },
            data: { status: 'CANCELLED' },
        });
    });

    test('cancelling it tells no one over the socket', async () => {
        const prisma = { dineInTab: { findUnique: jest.fn(async () => walkInTab), updateMany: jest.fn(async () => ({ count: 1 })) } };
        const { io, to } = ioSpy();
        await new DineInService(prisma, io).cancelTab('tab-1', 'biz-1');
        expect(to).not.toHaveBeenCalled();
    });
});

describe('a walk-in tab is in nobody\'s list', () => {
    test.each([undefined, null, 0, '12'])('a customer list without a real customer id (%p) is refused, never read unfiltered', async (customerId) => {
        const prisma = { dineInTab: { findMany: jest.fn(async () => []) } };
        await expect(dineInTabService.listCustomerTabs(prisma, { customerId })).rejects.toMatchObject({ httpStatus: 401 });
        await expect(new DineInService(prisma).getCustomerTabs(customerId)).rejects.toMatchObject({ httpStatus: 401 });
        expect(prisma.dineInTab.findMany).not.toHaveBeenCalled();
    });

    test('the business guest list leaves walk-in tabs out', async () => {
        const prisma = {
            businessProfile: { findFirst: jest.fn(async () => ({ id: 'biz-1' })) },
            businessEmployee: { findFirst: jest.fn(async () => null) },
            dineInTab: { findMany: jest.fn(async () => []) },
        };
        const req = { user: { id: 3 }, prisma, app: { get: () => null } };
        const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
        await controller.getGuests(req, res);
        expect(prisma.dineInTab.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { businessProfileId: 'biz-1', customerId: { not: null } },
        }));
    });
});

describe('a kitchen ticket from a tab: refused before anything is read', () => {
    const svc = () => {
        const prisma = { $transaction: jest.fn() };
        return { prisma, ops: new RestaurantOpsService(prisma) };
    };

    test.each([
        [{ dineInTabId: 'tab-1', businessOrderId: 'order-1' }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: 'everything' }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: [null] }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: [{ productId: 'p-1', quantity: 1 }] }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: [{ tabItemId: 'l-1' }, { tabItemId: 'l-1' }] }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: [{ tabItemId: 'l-1', quantity: 0 }] }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: [{ tabItemId: 'l-1', quantity: 1.5 }] }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', items: [{ tabItemId: 'l-1', modifiers: 'no onion' }] }, 'INVALID_INPUT'],
        [{ dineInTabId: 42 }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', serverName: 'x'.repeat(101) }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', specialInstructions: { text: 'no onion' } }, 'INVALID_INPUT'],
        [{ dineInTabId: 'tab-1', isRush: 'yes' }, 'INVALID_INPUT'],
    ])('%j', async (input, code) => {
        const { prisma, ops } = svc();
        await expect(ops.createKitchenOrder({ businessProfileId: 'biz-1', ...input })).rejects.toMatchObject({ code, statusCode: 400 });
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    test('without a tab id the order path is unchanged (no transaction, no tab read)', async () => {
        const prisma = {
            $transaction: jest.fn(),
            kitchenOrder: { count: jest.fn(async () => 0), create: jest.fn(async () => ({ id: 'k-1' })) },
            businessProduct: { findFirst: jest.fn(async () => ({ id: 'p-1', name: 'Jollof' })) },
        };
        await new RestaurantOpsService(prisma).createKitchenOrder({ businessProfileId: 'biz-1', dineInTabId: '', items: [{ productId: 'p-1', quantity: 1 }] });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.kitchenOrder.create.mock.calls[0][0].data).not.toHaveProperty('dineInTabId');
    });
});
