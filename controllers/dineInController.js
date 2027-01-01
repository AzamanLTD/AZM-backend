const dineInTabService = require('../services/dineInTabService');
const billRequests = require('../services/dineInBillRequestService');
const { resolveBusinessContext } = require('../middleware/requirePermission');
const { resolveBusinessActor } = require('../services/businessActor');
const tableScan = require('../services/dineInTableScanService');
const { requestedBusinessIdOf } = require('../services/businessSelection');
const { notifyDineInEvent } = require('../services/bizNotificationService');
const logger = require('../src/config/logger');
const sharedBills = require('../services/sharedBillService');

const serviceOptions = (req, extra = {}) => ({
    ...extra,
    io: req.app && typeof req.app.get === 'function'
        ? (req.app.get('socketio') || req.app.get('io'))
        : undefined,
});

// Business-side controllers derive the effective business through the ONE
// canonical context resolver (r32 item A): owner resolves to their owned
// profile, an active employee to their employment, and ADMIN impersonation is
// honored only through the validated req.adminBusinessScope. Never trust a
// body/query businessProfileId — the service accepts that identifier directly.
// NOTE: the legacy `req.adminScopedBusiness` property was pre-r32 dead code
// (the scope middleware never set it), so admin impersonation silently fell
// through to the owner lookup and 403'd.
const getEffectiveBusinessProfileId = async (req, prisma) => {
    if (!req.user?.id) return null;
    const context = await resolveBusinessContext(prisma, req.user, {
        adminScoped: Boolean(req.adminBusinessScope),
        adminScopedBusinessId: req.adminBusinessScope?.businessProfileId ?? null,
        requestedBusinessId: req.adminBusinessScope ? null : requestedBusinessIdOf(req),
    });
    return context ? context.businessProfileId : null;
};

exports.openTab = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const businessProfileId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessProfileId) return res.status(403).json({ success: false, message: 'No business profile.' });
        const result = await dineInTabService.openTab(prisma, serviceOptions(req, {
            businessProfileId,
            customerAzamanId: req.body.customerAzamanId,
            locationId: req.body.locationId,
            tableId: req.body.tableId,
            // 'GHS' opens a cedi tab (priced from confirmed GHS prices, closed
            // in cedis). Omitted keeps the legacy USDC tab.
            currency: req.body.currency,
            // walkIn: true opens a tab for a guest without the Azaman app: no
            // customer account, labelled with guestLabel or the table's label,
            // settled in cash at the till.
            walkIn: req.body.walkIn,
            guestLabel: req.body.guestLabel,
        }));
        res.status(201).json(result);
    } catch (err) {
        const status = err.code === 'TABLE_NOT_CLEARED' ? 409 : 400;
        res.status(status).json({ success: false, code: err.code || undefined, message: err.message });
    }
};

exports.addItem = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        // r32 item F: the tab must belong to the caller's effective business —
        // the route permission alone proves the CALLER is staff, not that the
        // TAB is theirs.
        const businessProfileId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessProfileId) return res.status(403).json({ success: false, message: 'No business profile.' });
        const result = await dineInTabService.addItem(prisma, serviceOptions(req, {
            businessProfileId,
            tabId: req.params.tabId,
            userId: req.user.id,
            productId: req.body.productId,
            name: req.body.name,
            unitPriceUsdc: req.body.unitPriceUsdc,
            priceGhs: req.body.priceGhs,
            selection: req.body.selection ?? req.body.variants,
            note: req.body.note ?? req.body.notes,
            quantity: req.body.quantity,
            // The counter's one tap: on the tab, and to the kitchen.
            send: req.body.send === true,
        }));
        res.json(result);
    } catch (err) {
        const status = err.code === 'GHS_PRICE_UNAVAILABLE' || err.code === 'GHS_OPTION_PRICE_UNAVAILABLE' ? 422 : 400;
        res.status(status).json({ success: false, code: err.code || undefined, message: err.message });
    }
};

exports.addCustomerItem = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const result = await dineInTabService.addCustomerItem(prisma, serviceOptions(req, {
            tabId: req.params.tabId,
            customerId: req.user.id,
            presenceSessionId: req.body.presenceSessionId,
            productId: req.body.productId,
            selection: req.body.selection ?? req.body.variants ?? {},
            note: req.body.note ?? req.body.notes,
            quantity: req.body.quantity,
        }));
        res.status(201).json({ success: true, item: result });
    } catch (err) {
        const ghsRefusal = err.code === 'GHS_PRICE_UNAVAILABLE' || err.code === 'GHS_OPTION_PRICE_UNAVAILABLE';
        res.status(ghsRefusal ? 422 : (err.status || 400)).json({ success: false, code: err.code || undefined, message: err.message });
    }
};

exports.finalizeTab = async (req, res) => {
    try {
        // r32: an empty-body finalize (no JSON content-type) must not crash.
        req.body = req.body || {};
        const prisma = req.prisma || req.app.get('prisma');
        // r32 item F: finalization is a state-changing settlement boundary —
        // the tab must belong to the caller's effective business.
        const businessProfileId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessProfileId) return res.status(403).json({ success: false, message: 'No business profile.' });
        const result = await dineInTabService.finalizeTab(prisma, serviceOptions(req, {
            businessProfileId,
            tabId: req.params.tabId,
            userId: req.user.id,
            taxRatePct: req.body.taxRatePct,
            tipUsdc: req.body.tipUsdc,
        }));
        res.json(result);
    } catch (err) {
        // WALK_IN_CASH_ONLY: a walk-in tab is closed in cash at the till
        // (POST /api/business-os/pos/cash-close-tab), never finalized for a
        // wallet payment nobody can make.
        const status = err.code === 'WALK_IN_CASH_ONLY' ? 409 : 400;
        res.status(status).json({ success: false, code: err.code || undefined, message: err.message });
    }
};

exports.confirmAndPay = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const result = await dineInTabService.confirmAndPay(prisma, serviceOptions(req, {
            tabId: req.params.tabId,
            customerId: req.user.id,
            tipUsdc: req.body.tipUsdc,
        }));
        res.json({ success: true, ...result });
    } catch (err) { res.status(400).json({ success: false, code: err.code || undefined, message: err.message }); }
};

// GET /api/dine-in/my-tabs?set=active|closed — the caller's own tabs.
exports.getMyTabs = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const tabs = await dineInTabService.listCustomerTabs(prisma, {
            customerId: req.user.id,
            set: req.query.set || 'active',
            limit: req.query.limit,
        });
        return res.json({ success: true, tabs: await billRequests.withBillRequests(prisma, tabs) });
    } catch (err) {
        return res.status(err.httpStatus || 500).json({ success: false, message: err.httpStatus ? err.message : 'Your tabs could not load.' });
    }
};

// The tab as GET /tabs/:tabId answers it: the tab with its table, its
// business (id, bizId, name, logo) and billRequestedAt. Shared with the table
// QR join so the app parses one shape.
const readTabView = async (req, prisma, { tabId, customerId, businessProfileId = null }) => {
    const tab = await dineInTabService.getTab(prisma, serviceOptions(req, {
        tabId,
        customerId,
        businessProfileId,
    }));
    const table = tab?.tableId
        ? await prisma.businessTable.findUnique({
            where: { id: tab.tableId },
            select: { id: true, label: true, locationId: true, isActive: true },
        })
        : null;
    const business = tab?.businessProfile?.id
        ? await prisma.businessProfile.findUnique({
            where: { id: tab.businessProfile.id },
            select: { id: true, bizId: true, businessName: true, isTesting: true, logoUrl: true },
        })
        : tab?.businessProfile;
    const [marked] = tab ? await billRequests.withBillRequests(prisma, [{ ...tab, businessProfileId: tab.businessProfileId || business?.id }]) : [tab];
    if (!tab) return tab;
    // Guests at the table and the shared bill, if any (shared bills).
    const [withBill] = await sharedBills.withSharedBills(prisma, [
        { ...tab, table, businessProfile: business, billRequestedAt: marked ? marked.billRequestedAt || null : null },
    ]);
    return withBill;
};

exports.getTab = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        // This endpoint serves both customer clients and the business portal.
        // A business identity is only granted to the shared-read adapter after
        // resolving the same canonical permission used by business mutations.
        // Otherwise the request remains customer-scoped by req.user.id.
        // The actor resolver answers an administrator as the mutations do.
        const actor = await resolveBusinessActor(prisma, req, { anyOf: ['restaurant.dinein.manage'] });
        const businessProfileId = actor ? actor.businessProfileId : null;
        const tab = await readTabView(req, prisma, {
            tabId: req.params.tabId,
            customerId: req.user.id,
            businessProfileId,
        });
        res.json({ success: true, tab });
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
};

// POST /api/dine-in/tables/:token/join — the customer scanned the QR code on
// a table. Answers { success, created, tab } with `tab` exactly as
// GET /tabs/:tabId gives it: 201 when a tab was opened, 200 when the
// customer's own tab at this table was returned. Refusals carry a `code`
// (services/dineInTableScanService).
exports.joinTable = async (req, res) => {
    const prisma = req.prisma || req.app.get('prisma');
    let joined;
    try {
        joined = await tableScan.joinTable(prisma, {
            token: req.params.token,
            customerId: req.user?.id,
            presenceSessionId: req.body?.presenceSessionId,
        });
    } catch (err) {
        if (err.httpStatus) {
            return res.status(err.httpStatus).json({
                success: false,
                code: err.code,
                message: err.message,
                ...(err.tabId ? { tabId: err.tabId } : {}),
            });
        }
        logger.error({ err }, '[dineIn.joinTable] failed');
        return res.status(500).json({ success: false, message: 'We could not open your tab just now. Please ask a waiter.' });
    }
    if (joined.created) {
        // The waiter's screen hears about a table that opened its own tab.
        notifyDineInEvent(prisma, {
            businessProfileId: joined.businessProfileId,
            tabId: joined.tabId,
            type: 'DINE_IN_TAB_OPENED',
            title: 'A table opened its own tab',
            body: `${joined.tableLabel || 'A table'} opened a tab by scanning the table QR code.`,
            extraMetadata: { openedVia: tableScan.OPENED_VIA_TABLE_QR, tableId: joined.tableId, tableLabel: joined.tableLabel || null },
            io: serviceOptions(req).io,
        }).catch(() => null);
        const io = serviceOptions(req).io;
        io?.to(`user_${req.user.id}`).emit('dine_in_tab_opened', {
            tabId: joined.tabId,
            businessProfileId: joined.businessProfileId,
            locationId: joined.locationId || null,
            tableId: joined.tableId,
        });
    }
    if (joined.guestJoined) {
        // A friend sat down at the host's table: the host hears about it and
        // can remove them from the bill screen.
        sharedBills.announceGuestJoined(prisma, serviceOptions(req).io, {
            tabId: joined.tabId, hostId: joined.hostId, guestId: req.user.id,
        }).catch(() => null);
    }
    const role = joined.role || 'HOST';
    try {
        const tab = await readTabView(req, prisma, { tabId: joined.tabId, customerId: req.user.id });
        return res.status(joined.created ? 201 : 200).json({ success: true, created: joined.created, role, tab });
    } catch (err) {
        logger.error({ err }, '[dineIn.joinTable] tab read failed');
        // The tab exists; the app can read it by id.
        return res.status(joined.created ? 201 : 200).json({ success: true, created: joined.created, role, tab: { id: joined.tabId } });
    }
};

exports.confirmTable = async (req, res) => {
    const prisma = req.prisma || req.app.get('prisma');
    const customerId = req.user?.id;
    try {
        const seat = await prisma.$transaction(tx => tableScan.confirmTable(tx, {
            customerId, presenceSessionId: req.body?.presenceSessionId, tableLabel: req.body?.tableLabel,
        }));
        const tab = await readTabView(req, prisma, { tabId: seat.tabId, customerId });
        if (tab?.status !== 'OPEN' || tab.customerId !== customerId || tab.reservationId != null ||
            tab.tableId !== seat.tableId || tab.locationId !== seat.locationId ||
            tab.businessProfileId !== seat.businessProfileId || tab.table?.locationId !== seat.locationId ||
            !tab.table.isActive) {
            return res.status(409).json({ success: false, code: 'TABLE_NOT_CONFIRMED', message: 'Ask your waiter to confirm the table on your account.' });
        }
        return res.json({ success: true, tab });
    } catch (err) {
        if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        logger.error({ err }, '[dineIn.confirmTable] failed');
        return res.status(500).json({ success: false, message: 'We could not confirm your table. Please ask a waiter.' });
    }
};

exports.getOpenTabs = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const businessProfileId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessProfileId) return res.status(403).json({ success: false, message: 'No business profile.' });
        const tabs = await dineInTabService.getOpenTabs(prisma, serviceOptions(req, {
            businessProfileId,
            userId: req.user.id,
            status: req.query.status,
        }));
        // Which tables asked for the bill (the waiter's screen shows them).
        const marked = await billRequests.withBillRequests(prisma, (tabs || []).map((t) => ({ ...t, businessProfileId: t.businessProfileId || businessProfileId })));
        // Guests at each table and the shared bill (shares, who paid, "paid by
        // X for Y"), for the waiter's and the counter's screens.
        res.json({ success: true, tabs: await sharedBills.withSharedBills(prisma, marked) });
    } catch (err) { res.status(400).json({ success: false, message: err.message });
    }
};

// POST /api/dine-in/tabs/:tabId/request-bill — the customer asks for the bill.
exports.requestBill = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const out = await billRequests.requestBill(prisma, {
            tabId: req.params.tabId,
            customerId: req.user.id,
            io: req.app.get('io') || null,
        });
        return res.json(out);
    } catch (err) {
        if (err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        return res.status(500).json({ success: false, message: 'We could not ask for the bill just now. Please ask your waiter.' });
    }
};

exports.reportDefault = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        // r32 item F: default reporting cancels the tab — the tab must belong
        // to the caller's effective business.
        const businessProfileId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessProfileId) return res.status(403).json({ success: false, message: 'No business profile.' });
        const result = await dineInTabService.reportDefault(prisma, serviceOptions(req, {
            businessProfileId,
            tabId: req.params.tabId,
            userId: req.user.id,
            reason: req.body.reason,
        }));
        res.json(result);
    } catch (err) { res.status(400).json({ success: false, message: err.message }); }
};

exports.getGuests = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const businessId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessId) return res.status(404).json({ success: false, message: 'No business profile.' });

        // Guests are Azaman customers. A walk-in tab has no customer account
        // and is not a guest record.
        const guests = await prisma.dineInTab.findMany({
            where: { businessProfileId: businessId, customerId: { not: null } },
            include: { customer: { select: { id: true, username: true, displayName: true, azamanId: true } } },
            distinct: ['customerId'],
            take: 50,
        });
        res.json({ success: true, guests: guests.map(g => g.customer) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.searchGuests = async (req, res) => {
    try {
        const prisma = req.prisma || req.app.get('prisma');
        const { query } = req.query;
        if (!query) return res.json({ success: true, guests: [] });

        const businessId = await getEffectiveBusinessProfileId(req, prisma);
        if (!businessId) return res.status(404).json({ success: false, message: 'No business profile.' });

        const guests = await prisma.dineInTab.findMany({
            where: {
                businessProfileId: businessId,
                customer: {
                    OR: [
                        { username: { contains: query, mode: 'insensitive' } },
                        { displayName: { contains: query, mode: 'insensitive' } },
                        { azamanId: { contains: query, mode: 'insensitive' } },
                    ],
                },
            },
            select: { customer: { select: { id: true, username: true, displayName: true, azamanId: true } } },
            distinct: ['customerId'],
            take: 10,
        });
        res.json({ success: true, guests: guests.map(g => g.customer) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

module.exports.serviceOptions = serviceOptions;
