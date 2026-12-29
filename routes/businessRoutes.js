// routes/businessRoutes.js
// =============================================================================
// AZAMAN — BUSINESS PORTAL ROUTES (2026-06-14, extended 2026-06-16)
// Mounted at /api/business.
//
// ORDERING IS CRITICAL in Express. Static paths must be declared BEFORE
// parameterised paths:
//   • orders/stats        BEFORE orders/:orderId
//   • kyb/* and products/* BEFORE /:bizId
//   • my-orders           BEFORE /:bizId
//   • /:bizId             MUST be last (it captures any single segment)
// =============================================================================

const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const { requireKyc } = require('../middleware/requireKyc');
const router = require('express').Router();
const { protect }       = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const { validate }      = require('../middleware/validate');
const { businessRegisterSchema, businessUpdateSchema } = require('../services/validation/businessSchemas');

const ctrl        = require('../controllers/businessController');
const { optionalAuth } = require('../middleware/optionalAuth');
const productCtrl = require('../controllers/businessProductController');
const productWork = require('../controllers/productWorkController');

const { requirePermission } = require('../middleware/requirePermission');
const { resolveBusinessActor } = require('../services/businessActor');

// Whose business a request reads, set on req.businessProfileId:
//   • the owner's own business;
//   • the employer of staff who hold one of `anyOf` (services/businessActor);
//   • the business an admin is scoped to (x-admin-business-id). That header is
//     validated by adminBusinessScope, and the admin is then checked by
//     requirePermission exactly as on the Business OS routes.
// Anyone else is refused with `refusal`. These routes used to find the
// business by who owns it and answer zeros (or an empty list) to everyone
// else, and a failed lookup was swallowed into the same zeros: staff and
// scoped admins read "nothing booked" when there were bookings.
const actingFor = (anyOf, refusal) => {
    const adminScoped = requirePermission(anyOf);
    return async (req, res, next) => {
        if (req.adminBusinessScope) return adminScoped(req, res, next);
        try {
            const actor = await resolveBusinessActor(req.app.get('prisma'), req, { anyOf });
            if (!actor) return res.status(403).json({ success: false, message: refusal });
            req.businessProfileId = actor.businessProfileId;
            return next();
        } catch (err) {
            logger.error({ err }, '[businessRoutes] could not resolve who is acting for the business');
            return res.status(500).json({ success: false, message: 'We could not check your access. Try again.' });
        }
    };
};

// The rights are the ones that already guard the same rows elsewhere.
// Reservations, checked-in ones included: the business's reservation list
// (reservationController RESERVATION_READ). Both check-in rights
// (reservations.manage, hotel.front_desk.manage) are in it.
const RESERVATION_READ = ['reservations.view', 'reservations.manage', 'hotel.front_desk.manage', 'hotel.guests.view'];
// Reviews: the business's own review list (GET /api/business-os/marketing/reviews).
const REVIEW_READ = ['marketing.view', 'reviews.view', 'reviews.respond'];
// Order counts and revenue: GET /orders/stats (businessOrderController ORDER_READ).
const ORDER_READ = ['orders.view', 'orders.manage'];
// Trips: the business's trip list (marketplaceController listMyTransitTrips).
const TRIP_READ = ['transit.trips.view', 'transit.trips.manage'];

const forReservations = actingFor(RESERVATION_READ, 'You do not have permission to see this business\'s reservations.');
const forCheckIns     = actingFor(RESERVATION_READ, 'You do not have permission to see this business\'s check-ins.');
const forReviews      = actingFor(REVIEW_READ, 'You do not have permission to see this business\'s reviews.');
const forOrders       = actingFor(ORDER_READ, 'You do not have permission to see this business\'s orders.');
const forTrips        = actingFor(TRIP_READ, 'You do not have permission to see this business\'s trips.');

const orderCtrl   = require('../controllers/businessOrderController');
const kybCtrl     = require('../controllers/businessKybController');
const notifCtrl   = require('../controllers/bizNotificationController');
const locationCtrl = require('../controllers/businessLocationController');
const invoiceCtrl  = require('../controllers/businessInvoiceController');
const catalogCtrl  = require('../controllers/catalogSectionController');

// Business account routes. Zod validate() guards register/profile at the edge,
// mirroring withdrawalRoutes; controllers keep their fallback checks intact.
router.post('/register', protectActive, validate(businessRegisterSchema), ctrl.registerBusiness);
router.get('/subcategories', ctrl.getSubcategories);         // public — category hierarchy
router.get('/search', optionalAuth, ctrl.searchBusinesses);  // public, personalises story state when a token is present
router.get('/me', protect, ctrl.getMyBusiness);
router.patch('/profile', protect, validate(businessUpdateSchema), ctrl.updateBusinessProfile);

// KYB routes (before /:bizId)
router.post('/kyb/submit',  protect, kybCtrl.submitKybDocuments);
router.get('/kyb/status',   protect, kybCtrl.getKybStatus);

// Product routes
router.get('/products',               protect, productCtrl.listMyProducts);
router.post('/products',              protect, productCtrl.createProduct);
// Before /products/:productId, which would read "manage" as an id.
router.get('/products/manage',            protect, productWork.list);
router.get('/products/manage/:productId', protect, productWork.read);
router.post('/products/save',             protect, productWork.save);
router.put('/products/:productId/save',   protect, productWork.save);
router.get('/products/:productId',             productCtrl.getProduct);   // PUBLIC
router.patch('/products/:productId/photos', protect, productCtrl.updateProductPhotos);
router.patch('/products/:productId',  protect, productCtrl.updateProduct);
router.delete('/products/:productId', protect, productCtrl.deleteProduct);

// Order routes — stats BEFORE /:orderId
router.get('/orders/stats',                 protect, orderCtrl.getBusinessStats);
router.get('/orders',                       protect, orderCtrl.listBusinessOrders);
router.get('/orders/:orderId',              protect, orderCtrl.getOrder);
router.patch('/orders/:orderId/delivered',  protectActive, orderCtrl.markDelivered);
// One day beside the same day last month (owner or an order right).
router.get('/order-report', protect, require('../controllers/businessOrderReportController').getOrderReport);

// Driver requests are private and do not authorize charges or dispensing.
const fuelRequests = require('../services/businessOS/fuelRequests');
const driver = action => async (req, res, next) => {
    try {
        const result = await action(req.app.get('prisma'), req);
        res.set('Cache-Control', 'no-store').json({ success: true, ...result });
    } catch (err) {
        if (!err.statusCode) return next(err);
        res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
    }
};
router.get('/fuel-requests/current', protectActive, driver((db, req) =>
    fuelRequests.current(db, req.user.id)));
router.post('/fuel-requests', protectActive, driver((db, req) =>
    fuelRequests.create(db, req.app, req.user.id, req.body)));
router.post('/fuel-requests/:id/cancel', protectActive, driver((db, req) =>
    fuelRequests.cancel(db, req.user.id, req.params.id)));

// Customer order history (any authenticated user)
router.get('/my-orders', protect, orderCtrl.listMyOrders);

// Notification feed (owner only) — static paths before /:bizId
router.get('/notifications',              protect, notifCtrl.getNotifications);
router.get('/notifications/unread-count', protect, notifCtrl.getUnreadCount);
router.post('/notifications/read-all',    protect, notifCtrl.markAllAsRead);
router.post('/notifications/read/:id',    protect, notifCtrl.markAsRead);

// =============================================================================
// DISCOVERY SPRINT (2026-06-20) — Locations, Tables, Invoices, Reviews
// All registered BEFORE the /:bizId catch-all below. Single-segment static
// paths (/locations, /invoices, /reviews, /customers/lookup, /search/nearby)
// MUST precede /:bizId or Express would match them as a bizId.
// =============================================================================

// ── LOCATION ROUTES ──────────────────────────────────────────────────────────
router.get('/search/nearby',                          locationCtrl.searchNearby);   // public
router.post('/locations',                  protect, protectActive, locationCtrl.createLocation);
router.get('/locations',                   protect,                locationCtrl.listMyLocations);
router.patch('/locations/:locationId',     protect, protectActive, locationCtrl.updateLocation);
router.delete('/locations/:locationId',    protect, protectActive, locationCtrl.deleteLocation);
router.post('/locations/:locationId/tables', protect, protectActive, locationCtrl.createTable);
router.get('/locations/:locationId/tables',  protect,              locationCtrl.listTables);
router.delete('/tables/:tableId',          protect, protectActive, locationCtrl.deleteTable);
router.get('/:bizId/locations',                       locationCtrl.getPublicLocations); // public
// Public: the business's promotions running now (services/promotionService
// publicPromotionView — no usage counts, usage limits or notes).
router.get('/:bizId/promotions', async (req, res) => {
  const prisma = req.app.get('prisma');
  try {
    const biz = await prisma.businessProfile.findUnique({ where: { bizId: req.params.bizId }, select: { id: true, isSuspended: true } });
    if (!biz || biz.isSuspended) return res.status(404).json({ success: false, message: 'Business not found.' });
    const promotions = await require('../services/promotionService').listActivePromotions(prisma, { businessProfileId: biz.id });
    return res.json({ success: true, promotions });
  } catch (err) {
    logger.error({ err }, '[getPublicPromotions]');
    return res.status(500).json({ success: false, message: 'We could not load the promotions. Try again.' });
  }
});
router.get('/:bizId/products',                        productCtrl.listProductsByBizId); // public

// ── INVOICE ROUTES ────────────────────────────────────────────────────────────
router.get('/customers/lookup',            protect,                invoiceCtrl.lookupCustomer);
router.get('/invoices/lookup/:azmId',      protect,                invoiceCtrl.lookupByAzmId);
router.post('/invoices',                   protect, protectActive, invoiceCtrl.createInvoice);
router.get('/invoices',                    protect,                invoiceCtrl.listInvoices);
router.get('/invoices/people',             protect,                invoiceCtrl.listPeople); // before /:invoiceId
router.get('/invoices/:invoiceId',         protect,                invoiceCtrl.getInvoice);
router.post('/invoices/:invoiceId/send',   protect, protectActive, invoiceCtrl.sendInvoice);
router.post('/invoices/:invoiceId/remind', protect, protectActive, invoiceCtrl.remindInvoice);
router.post('/invoices/:invoiceId/email',  protect, protectActive, invoiceCtrl.emailInvoice);
router.post('/invoices/:invoiceId/void',   protect, protectActive, invoiceCtrl.voidInvoice);
// The shop records a payment made to it directly (cash, MoMo, bank); no money moves.
router.post('/invoices/:invoiceId/mark-paid', protect, protectActive, invoiceCtrl.markInvoicePaid);
router.post('/invoices/:invoiceId/undo-paid', protect, protectActive, invoiceCtrl.undoInvoicePaid);
router.post('/invoices/:invoiceId/pay',    protect, protectActive, requireKyc('pay'), invoiceCtrl.payInvoice);

// ── REVIEW ROUTES ─────────────────────────────────────────────────────────────
router.post('/reviews',                    protect, protectActive, invoiceCtrl.createReview);
router.get('/reviews/eligible',            protect, protectActive, invoiceCtrl.listReviewableSources); // before /:bizId
router.get('/:bizId/reviews',                         invoiceCtrl.listReviews);      // public

// ── CATALOG SECTION ROUTES (2026-06-24) ───────────────────────────────────────
// Static /catalog/* paths and the two-segment /:bizId/menu lookup, all declared
// before the /:bizId single-segment catch-all below.
router.get('/:bizId/menu',                     catalogCtrl.getPublicMenu);          // public
router.get('/:bizId/experience',               ctrl.getPublicExperience);           // public — vertical the app opens the store into
router.get('/catalog/sections',                protect, catalogCtrl.listMySections);
router.post('/catalog/sections',               protect, catalogCtrl.createSection);
router.patch('/catalog/sections/:sectionId',   protect, catalogCtrl.updateSection);
router.delete('/catalog/sections/:sectionId',  protect, catalogCtrl.deleteSection);

// ── TRANSIT VEHICLE ROUTES (B-13, 2026-06-28) ─────────────────────────────────
// Business owners manage their fleet vehicles for ride-hailing/delivery.
router.get('/vehicles',                        protect,                ctrl.listVehicles);
router.post('/vehicles',                       protect, protectActive, ctrl.createVehicle);
router.patch('/vehicles/:vehicleId',           protect, protectActive, ctrl.updateVehicle);
router.delete('/vehicles/:vehicleId',          protect, protectActive, ctrl.deleteVehicle);

// ── MISSING ROUTES (found by route-checker) ─────────────────────────────────
// These endpoints are called by the frontend but had no backend route.
// Each answers the owner, staff holding a right for that data, or an admin
// scoped to the business (actingFor above); anyone else gets a 403.

// GET /api/business/reservations/stats
router.get('/reservations/stats', protect, forReservations, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const bpId = req.businessProfileId;

        // One row per stored status (ReservationStatus). A cancellation is
        // stored as CANCELLED_CUSTOMER or CANCELLED_BUSINESS and a finished
        // stay as CHECKED_OUT (COMPLETED on older rows). This used to count a
        // status 'CANCELLED' that does not exist; Prisma refuses that, so the
        // route answered 500 to everyone it served.
        const rows = await prisma.reservation.groupBy({
            by: ['status'],
            where: { businessProfileId: bpId },
            _count: { _all: true },
        });
        const held = Object.fromEntries(rows.map((r) => [r.status, r._count._all]));
        const of = (...statuses) => statuses.reduce((sum, s) => sum + (held[s] || 0), 0);

        res.json({
            total: rows.reduce((sum, r) => sum + r._count._all, 0),
            pending: of('PENDING'),
            confirmed: of('CONFIRMED'),
            cancelled: of('CANCELLED_CUSTOMER', 'CANCELLED_BUSINESS'),
            checkedIn: of('CHECKED_IN'),
            completed: of('CHECKED_OUT', 'COMPLETED'),
            noShow: of('NO_SHOW'),
        });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// When a guest arrived: checkedInAt, the date and time the check-in was
// recorded. A check-in counts from that moment, not from when the booking
// was made, and still counts after the guest has checked out.
// Any row that is or was checked in (checked in, checked out, completed)
// with no checkedInAt counts from when it was created instead. For a
// front-desk walk-in made before walk-ins recorded checkedInAt that is right:
// it was created on arrival. For any other old row it is the booking date,
// the only date the row has; that can place it in the wrong week or month.
const ARRIVED = ['CHECKED_IN', 'CHECKED_OUT', 'COMPLETED'];
const arrivedSince = (businessProfileId, since) => ({
    businessProfileId,
    OR: [
        { checkedInAt: { gte: since } },
        { checkedInAt: null, status: { in: ARRIVED }, createdAt: { gte: since } },
    ],
});

// GET /api/business/checkin/stats
router.get('/checkin/stats', protect, forCheckIns, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const bpId = req.businessProfileId;

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const [todayCount, weekCount, monthCount] = await Promise.all([
            prisma.reservation.count({ where: arrivedSince(bpId, today) }),
            prisma.reservation.count({ where: arrivedSince(bpId, new Date(Date.now() - 7 * 864e5)) }),
            prisma.reservation.count({ where: arrivedSince(bpId, new Date(Date.now() - 30 * 864e5)) }),
        ]);

        res.json({ today: todayCount, week: weekCount, month: monthCount });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GET /api/business/checkin/recent
router.get('/checkin/recent', protect, forCheckIns, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const bpId = req.businessProfileId;

        // A page is 1 to 100 rows (20 unless asked), from row 0 or later.
        // Unbounded, one call could pull every guest in house, and a negative
        // skip made Prisma throw, which answered 500.
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
        const skip = Math.max(parseInt(req.query.skip, 10) || 0, 0);

        const recent = await prisma.reservation.findMany({
            where: { businessProfileId: bpId, status: 'CHECKED_IN' },
            // Latest arrival first. Guests with no arrival time recorded come
            // after all the others. updatedAt moves on any later edit, so it
            // only breaks ties and orders those guests among themselves.
            orderBy: [{ checkedInAt: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }],
            take: limit,
            skip,
            select: { id: true, reservationRef: true, customerId: true, guestName: true, startDatetime: true, endDatetime: true, dayStay: true, partySize: true, amountUsdc: true, currency: true, amountGhs: true, checkedInAt: true, updatedAt: true },
        });

        res.json(recent);
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GET /api/business/reviews/stats
router.get('/reviews/stats', protect, forReviews, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const bpId = req.businessProfileId;

        const reviews = await prisma.businessReview.findMany({
            where: { businessProfileId: bpId, hiddenAt: null },
            select: { rating: true },
        });

        const total = reviews.length;
        const avg = total > 0 ? (reviews.reduce((s, r) => s + (r.rating || 0), 0) / total) : 0;
        const distribution = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
        reviews.forEach(r => { if (r.rating >= 1 && r.rating <= 5) distribution[r.rating]++; });

        res.json({ total, average: +avg.toFixed(2), distribution });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GET /api/business/marketplace/stats
router.get('/marketplace/stats', protect, forOrders, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const bpId = req.businessProfileId;

        const [orders, products, reviews, revenue, revenueGhs] = await Promise.all([
            prisma.businessOrder.count({ where: { businessProfileId: bpId } }),
            prisma.businessProduct.count({ where: { businessProfileId: bpId } }),
            prisma.businessReview.count({ where: { businessProfileId: bpId, hiddenAt: null } }),
            prisma.businessOrder.aggregate({ where: { businessProfileId: bpId, status: 'COMPLETED' }, _sum: { amountUsdc: true } }),
            prisma.businessOrder.aggregate({ where: { businessProfileId: bpId, status: 'COMPLETED', currency: 'GHS' }, _sum: { amountGhs: true } }),
        ]);

        // `revenue` is the USDC sum it always was: a cedi order has no USDC
        // amount, so it was left out. Cedis are their own figure, never added in.
        res.json({
            orders, products, reviews,
            revenue: +((revenue._sum.amountUsdc || 0).toString()),
            revenueByCurrency: {
                USDC: new Prisma.Decimal(String(revenue._sum.amountUsdc ?? 0)).toFixed(8),
                GHS: new Prisma.Decimal(String(revenueGhs._sum.amountGhs ?? 0)).toFixed(2),
            },
        });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

// GET /api/business/transit/trips
router.get('/transit/trips', protect, forTrips, async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const bpId = req.businessProfileId;

        const trips = await prisma.transitTrip.findMany({
            where: { businessProfileId: bpId },
            orderBy: { departureAt: 'desc' },
            take: 100,
        });
        res.json(trips);
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});


// Public business profile lookup — MUST be last
router.get('/:bizId', optionalAuth, ctrl.getBusinessByBizId);  // public; personalises the story ring when a token is present

module.exports = router;
