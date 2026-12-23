// =============================================================================
// Shop and restaurant work is done by staff too. Store orders, invoices,
// products and menu sections were owner-only (the business looked up by the
// caller's own id). They now resolve who acts for which business
// (services/businessActor):
//   • orders: orders.view to read, orders.manage to hand over;
//   • invoices: invoices.view to read, invoices.manage to create and send,
//     invoices.void to void;
//   • products and sections: a menu or retail view right to read, a menu or
//     retail manage right to change;
//   • anyone else: refused, and nothing runs.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/requirePermission', () => ({ resolveBusinessContext: jest.fn(), resolvePermissions: jest.fn() }));
jest.mock('../services/businessOrderService', () => ({
    listOrdersForBusiness: jest.fn(async () => ({ orders: [] })),
    getBusinessStats: jest.fn(async () => ({})),
}));
jest.mock('../services/businessInvoiceService', () => ({ voidInvoice: jest.fn(async () => ({ id: 'inv-1', status: 'VOID' })) }));

const perm = require('../middleware/requirePermission');
const orderSvc = require('../services/businessOrderService');
const invoiceSvc = require('../services/businessInvoiceService');
const orders = require('../controllers/businessOrderController');
const invoices = require('../controllers/businessInvoiceController');
const { actorProfile } = require('../services/businessActor');

const PROFILE = { id: 'bp-1', userId: 20, businessName: 'Chef Abby', kybStatus: 'VERIFIED', isSuspended: false };
const prisma = { businessProfile: { findUnique: jest.fn(async () => ({ ...PROFILE })) } };
const res = () => { const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };
const asStaff = (permissions) => {
    perm.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: false, isEmployee: true });
    perm.resolvePermissions.mockResolvedValue(permissions);
};
const req = (extra = {}) => ({ app: { get: (k) => (k === 'prisma' ? prisma : null) }, user: { id: 31 }, params: {}, query: {}, body: {}, ...extra });

beforeEach(() => jest.clearAllMocks());

describe('the business a staff member acts for', () => {
    test('needs one of the rights asked for', async () => {
        asStaff(['orders.view']);
        expect((await actorProfile(prisma, { id: 31 }, ['orders.view'])).id).toBe('bp-1');
        expect(await actorProfile(prisma, { id: 31 }, ['orders.manage'])).toBeNull();
    });
    test('the owner holds every right', async () => {
        perm.resolveBusinessContext.mockResolvedValue({ businessProfileId: 'bp-1', isBusinessOwner: true });
        expect((await actorProfile(prisma, { id: 20 }, ['invoices.void'])).id).toBe('bp-1');
        expect(perm.resolvePermissions).not.toHaveBeenCalled();
    });
});

describe('store orders', () => {
    test('staff with orders.view see the business orders', async () => {
        asStaff(['orders.view']);
        const r = res();
        await orders.listBusinessOrders(req(), r);
        expect(r.status).toHaveBeenCalledWith(200);
        expect(orderSvc.listOrdersForBusiness.mock.calls[0][1]).toEqual(expect.objectContaining({ businessProfileId: 'bp-1' }));
    });
    test('without an order right: refused, nothing read', async () => {
        asStaff(['shifts.view']);
        const r = res();
        await orders.listBusinessOrders(req(), r);
        expect(r.status).toHaveBeenCalledWith(403);
        expect(orderSvc.listOrdersForBusiness).not.toHaveBeenCalled();
    });
});

describe('invoices', () => {
    test('voiding needs invoices.void, even with invoices.manage', async () => {
        asStaff(['invoices.manage']);
        let r = res();
        await invoices.voidInvoice(req({ params: { invoiceId: 'inv-1' } }), r);
        expect(r.status).toHaveBeenCalledWith(403);
        expect(invoiceSvc.voidInvoice).not.toHaveBeenCalled();

        asStaff(['invoices.void']);
        r = res();
        await invoices.voidInvoice(req({ params: { invoiceId: 'inv-1' } }), r);
        expect(invoiceSvc.voidInvoice).toHaveBeenCalledTimes(1);
    });
    test('someone with no business: 404', async () => {
        perm.resolveBusinessContext.mockResolvedValue(null);
        const r = res();
        await invoices.voidInvoice(req({ params: { invoiceId: 'inv-1' } }), r);
        expect(r.status).toHaveBeenCalledWith(404);
    });
});
