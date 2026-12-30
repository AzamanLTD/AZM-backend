// =============================================================================
// Kitchen tickets carry no customer secrets.
//
// GET /api/business-os/restaurant/kds and the status/bump answers included
// each ticket's order with the customer's whole User row (password hash,
// twoFactorSecret, pinHash, phone, balances) for anyone with kitchen rights.
// Now the order is { id, orderRef, status, customer: { id, username } }.
// The "order ready" SMS still reads the customer's phone, and the phone is
// removed before the ticket is returned.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockNotifyOrderReady = jest.fn(async () => {});
jest.mock('../services/messagingChannels', () => ({ notifyOrderReady: mockNotifyOrderReady }));

const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');

const SECRET_USER_COLUMNS = ['password', 'twoFactorSecret', 'pinHash', 'email', 'phoneNumber', 'availableBalance', 'idNumber', 'fcmToken'];
const FULL_CUSTOMER = {
    id: 40, username: 'ama', email: 'ama@x.com', password: '$2a$10$hash', twoFactorSecret: 'SEED',
    pinHash: '$2a$10$pin', phoneNumber: '+233244000000', availableBalance: 900, idNumber: 'enc', fcmToken: 'tok',
};

// As Prisma does: a nested `select` returns exactly the named columns, an
// `include: { customer: true }` returns the whole row.
const project = (row, spec) => {
    if (spec === true) return row;
    if (spec.select) {
        return Object.fromEntries(Object.entries(spec.select).filter(([, v]) => v).map(([k, v]) => [k, v === true ? row[k] : project(row[k], v)]));
    }
    if (spec.include) {
        const out = { ...row };
        for (const [k, v] of Object.entries(spec.include)) out[k] = project(row[k], v);
        return out;
    }
    return row;
};

const ORDER = { id: 'bo-1', orderRef: 'ORD-1', status: 'PAID', customerId: 40, amountUsdc: 20, customer: FULL_CUSTOMER };
const ticket = (status) => ({ id: 'k1', businessProfileId: 'biz', status, ticketNumber: 3, isRush: false, items: [{ id: 'i1', station: 'HOT', status }], businessOrder: ORDER });

function prismaStub(status = 'PREPARING') {
    const read = (args) => {
        const t = ticket(status);
        const inc = args.include || {};
        return { ...t, businessOrder: inc.businessOrder ? project(ORDER, inc.businessOrder) : undefined, items: inc.items ? t.items : undefined };
    };
    return {
        $transaction(work) { return work(this); },
        kitchenOrder: {
            findMany: jest.fn(async (args) => [read(args)]),
            findFirst: jest.fn(async () => ({ id: 'k1', status })),
            findUnique: jest.fn(async (args) => read(args)),
            update: jest.fn(async (args) => ({ ...read(args), status: args.data.status })),
            // The status move is conditional on the status read (two staff
            // bumping at once move a ticket one step).
            updateMany: jest.fn(async () => ({ count: 1 })),
        },
        catalogSection: { findMany: jest.fn(async () => []) },
    };
}

const assertNoSecrets = (value) => {
    const text = JSON.stringify(value);
    for (const col of SECRET_USER_COLUMNS) expect(text).not.toContain(`"${col}"`);
    expect(text).not.toContain('+233244000000');
};

describe('kitchen display: the order on a ticket', () => {
    test('the board selects only id, orderRef, status and the customer\'s id and username', async () => {
        const prisma = prismaStub();
        const board = await new RestaurantOpsService(prisma).getKDSBoard('biz');
        const args = prisma.kitchenOrder.findMany.mock.calls[0][0];
        expect(args.include.businessOrder).toEqual({ select: { id: true, orderRef: true, status: true, customer: { select: { id: true, username: true, displayName: true } } } });
        expect(board.allOrders[0].businessOrder.customer).toEqual({ id: 40, username: 'ama' });
        assertNoSecrets(board);
    });

    test('bumping to READY texts the customer and returns the ticket without the phone', async () => {
        const prisma = prismaStub('PREPARING');
        const out = await new RestaurantOpsService(prisma).updateOrderStatus('k1', 'READY', 'biz');
        expect(mockNotifyOrderReady).toHaveBeenCalledWith('biz', '+233244000000', 'ORD-1');
        expect(out.businessOrder).toEqual({ id: 'bo-1', orderRef: 'ORD-1', status: 'PAID', customer: { id: 40, username: 'ama' } });
        assertNoSecrets(out);
    });

    test('re-sending the current status answers with the same narrow order', async () => {
        const prisma = prismaStub('READY');
        const out = await new RestaurantOpsService(prisma).updateOrderStatus('k1', 'READY', 'biz');
        assertNoSecrets(out);
        expect(out.businessOrder.customer).toEqual({ id: 40, username: 'ama' });
    });

    test('bump returns no customer secrets', async () => {
        const prisma = prismaStub('NEW');
        const out = await new RestaurantOpsService(prisma).bumpOrderStatus('k1', 'biz');
        assertNoSecrets(out);
    });
});
