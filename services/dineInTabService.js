// Adapter: bridges dineInController to DineInService class
const DineInService = require('./marketplace/dineInService');
const { assertCustomerId } = require('./dineInWalkIn');
const sharedBills = require('./sharedBillService');
const { notifyDineInEvent } = require('./bizNotificationService');
const { lineKitchenStates } = require('./businessOS/kitchenRoutingService');
const {
    addItem: addItemAtomically,
    addCustomerItem: addCustomerItemAtomically,
    removeItem: removeItemAtomically,
    takeOffBill,
} = require('./dineInTabMutationService');

const service = (prisma, opts = {}) => new DineInService(prisma, opts.io);

const notify = (prisma, opts, result, type, extra = {}) => notifyDineInEvent(prisma, {
    businessProfileId: extra.businessProfileId || result?.businessProfileId || result?.tab?.businessProfileId,
    tabId: extra.tabId || result?.id || result?.tab?.id,
    type,
    totalAmount: extra.totalAmount,
    extraMetadata: extra.metadata,
    io: opts?.io,
}).catch(() => null);

const normalizeQuantity = (quantity) => {
    const qty = Number(quantity ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
        throw new Error('quantity must be an integer from 1 to 50.');
    }
    return qty;
};

const replayPaymentFromDurableState = (tab) => {
    const invoice = tab?.invoice;
    if (!tab || invoice?.status !== 'PAID' || !invoice.payTxHash) return null;
    const billPlusTip = Number(invoice.billTotalUsdc || 0) + Number(invoice.tipUsdc || 0);
    const fee = Number(invoice.feeUsdc || 0);
    const businessReceives = invoice.customerCoveredFee ? billPlusTip : billPlusTip - fee;
    return {
        tab,
        invoice,
        payment: {
            invoice,
            customerPays: Number(invoice.customerPaidUsdc || 0),
            businessReceives,
            fee,
            alreadyPaid: true,
        },
    };
};

const notifyRecoveredPayment = async (prisma, tab, io) => {
    await notify(prisma, { io }, {
        tab,
        businessProfileId: tab?.businessProfileId,
    }, 'DINE_IN_TAB_PAID', {
        tabId: tab?.id,
        totalAmount: Number(tab?.invoice?.customerPaidUsdc || 0),
        metadata: { invoiceId: tab?.invoice?.id },
    });
};

exports.openTab = async (prisma, opts) => {
    const result = await service(prisma, opts).openTab({
        businessProfileId: opts.businessProfileId,
        azamanId: opts.azamanId || opts.customerAzamanId,
        locationId: opts.locationId,
        tableId: opts.tableId,
        currency: opts.currency,
        // A guest without the Azaman app: a tab with no customer account.
        // Only the boolean true opens one.
        walkIn: opts.walkIn === true ? true : undefined,
        guestLabel: opts.guestLabel,
    });
    await notify(prisma, opts, result, 'DINE_IN_TAB_OPENED');
    return result;
};

exports.addItem = async (prisma, opts) => addItemAtomically(prisma, {
    tabId: opts.tabId,
    businessProfileId: opts.businessProfileId,
    productId: opts.productId,
    name: opts.name,
    price: opts.price ?? opts.unitPriceUsdc,
    priceGhs: opts.priceGhs,
    quantity: normalizeQuantity(opts.quantity),
    selection: opts.selection,
    note: opts.note ?? opts.notes,
    addedBy: opts.addedBy ?? opts.userId,
    send: opts.send === true,
    io: opts.io,
});

exports.addCustomerItem = async (prisma, opts) => addCustomerItemAtomically(prisma, {
    tabId: opts.tabId,
    customerId: opts.customerId ?? opts.userId,
    presenceSessionId: opts.presenceSessionId,
    productId: opts.productId,
    selection: opts.selection,
    note: opts.note,
    quantity: normalizeQuantity(opts.quantity),
    io: opts.io,
});

exports.finalizeTab = async (prisma, opts) => {
    const dineIn = service(prisma, opts);
    const result = opts.verifyRoom
        ? await dineIn.finalizeTab(opts.tabId, opts.businessProfileId, opts.verifyRoom)
        : await dineIn.finalizeTab(opts.tabId, opts.businessProfileId);
    await notify(prisma, opts, result, 'DINE_IN_TAB_FINALIZED', {
        tabId: opts.tabId,
        totalAmount: result?.currency === 'GHS' ? result.grandTotalGhs : result?.grandTotalUsdc ?? result?.subtotalUsdc,
        metadata: result?.currency === 'GHS' ? { currency: 'GHS' } : undefined,
    });
    return result;
};

exports.getTabs = async (prisma, opts) => service(prisma, opts).getBusinessTabs(opts.businessProfileId, opts.status);
exports.getOpenTabs = exports.getTabs;
exports.getCustomerTabs = async (prisma, opts) => service(prisma, opts).getCustomerTabs(opts.userId, opts.status);

// The customer's own tabs for the app's Orders & bookings hub: the ones that
// still need them (OPEN: being served; FINALIZED: the bill is ready to pay)
// by default, or the recent closed ones. Newest first, bounded.
const CUSTOMER_TAB_SETS = Object.freeze({
    active: ['OPEN', 'FINALIZED'],
    closed: ['CLOSED', 'PAID', 'CANCELLED'],
});
exports.listCustomerTabs = async (prisma, { customerId, set = 'active', limit = 30 }) => {
    // Never "no filter" or "customerId IS NULL": a walk-in tab is in nobody's
    // list.
    assertCustomerId(customerId);
    const statuses = CUSTOMER_TAB_SETS[set];
    if (!statuses) throw Object.assign(new Error('set must be active or closed.'), { httpStatus: 400 });
    // Their own tabs, and the tabs they sit at as a guest (shared bills).
    return prisma.dineInTab.findMany({
        where: {
            status: { in: statuses },
            OR: [
                { customerId },
                { guests: { some: { userId: customerId, status: 'ACTIVE' } } },
            ],
        },
        include: {
            items: true,
            businessProfile: { select: { id: true, bizId: true, businessName: true, isTesting: true, logoUrl: true } },
            table: { select: { id: true, label: true } },
        },
        orderBy: { openedAt: 'desc' },
        take: Math.min(Math.max(parseInt(limit, 10) || 30, 1), 50),
    });
};

exports.getTab = async (prisma, { tabId, customerId, businessProfileId, io }) => {
    const svc = new DineInService(prisma, io);
    const tab = await svc.getTab(tabId);
    if (!tab) throw new Error('Tab not found.');
    const isBusinessReader = businessProfileId != null && tab.businessProfile?.id === businessProfileId;
    const isCustomerReader = customerId != null && tab.customerId === customerId;
    // A guest at the host's table (shared bills) reads the same tab.
    const isGuestReader = !isBusinessReader && !isCustomerReader && customerId != null
        && await sharedBills.isActiveGuest(prisma, tab.id, customerId);
    if (!isBusinessReader && !isCustomerReader && !isGuestReader) throw new Error('Not authorized to view this tab.');
    // Each line says how far it got in the kitchen (kitchenRoutingService
    // lineKitchenStates): the customer's bill shows it, live over the tab room.
    const states = new Map(lineKitchenStates(tab.items, tab.kitchenOrders).map((l) => [l.tabItemId, l]));
    return {
        ...tab,
        items: (tab.items || []).map((item) => ({
            ...item,
            kitchenState: states.get(item.id)?.kitchenState || 'NOT_SENT',
            // When the line reached that state; null when the server did not store the moment.
            kitchenStateSince: states.get(item.id)?.kitchenStateSince || null,
        })),
    };
};

exports.confirmTab = async (prisma, { tabId, customerId, io }) => service(prisma, { io }).confirmTab(tabId, customerId);

exports.confirmAndPay = async (prisma, { tabId, customerId, tipUsdc, io }) => {
    const svc = new DineInService(prisma, io);
    // Preserve the adapter's historical compatibility contract for service
    // implementations that expose only confirmTab. The durable replay recovery
    // path requires confirmAndPay + getTab and is intentionally opt-in.
    if (typeof svc.confirmAndPay !== 'function') {
        return svc.confirmTab(tabId, customerId);
    }

    try {
        const result = await svc.confirmAndPay(tabId, customerId, { tipUsdc });
        if (result?.payment?.alreadyPaid && result.tab?.status === 'FINALIZED') result.tab = await svc.confirmTab(tabId, customerId);
        if (!result?.payment?.alreadyPaid) {
            await notify(prisma, { io }, result, 'DINE_IN_TAB_PAID', { tabId, totalAmount: result?.tab?.grandTotalUsdc, metadata: { invoiceId: result?.invoice?.id || result?.payment?.invoice?.id } });
        }
        return result;
    } catch (error) {
        if (typeof svc.getTab !== 'function') throw error;
        const recovered = replayPaymentFromDurableState(await svc.getTab(tabId));
        if (!recovered || recovered.tab.customerId !== customerId) throw error;

        if (recovered.tab.status === 'FINALIZED') {
            try {
                recovered.tab = await svc.confirmTab(tabId, customerId);
                recovered.payment.invoice = recovered.tab?.invoice || recovered.invoice;
            } catch (recoveryError) {
                const reread = await svc.getTab(tabId);
                if (reread?.status !== 'CLOSED') throw recoveryError;
                recovered.tab = reread;
            }
        }
        if (recovered.tab.status !== 'CLOSED') throw error;
        await notifyRecoveredPayment(prisma, recovered.tab, io);
        return recovered;
    }
};

exports.cancelTab = async (prisma, opts) => service(prisma, opts).cancelTab(opts.tabId, opts.businessProfileId);
exports.reportDefault = exports.cancelTab;

// Kept as an internal adapter export for callers that historically invoked item
// removal through the service module; the HTTP business route currently does
// not expose it, but any future mutation must use the same row-lock boundary.
exports.takeOffBill = takeOffBill;

exports.removeItem = async (prisma, opts) => removeItemAtomically(prisma, {
    tabId: opts.tabId,
    itemId: opts.itemId,
});
