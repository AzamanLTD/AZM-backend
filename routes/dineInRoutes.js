const express = require('express');
const { requireKyc } = require('../middleware/requireKyc');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const ctrl = require('../controllers/dineInController');
const { kybGate } = require('../middleware/kybGateMiddleware');
const { require2FA } = require('../middleware/require2FA');
const { requirePermission } = require('../middleware/requirePermission');

const dineInManage = requirePermission('restaurant.dinein.manage');

// Business-side. These operations mutate/read the business's dine-in surface and
// therefore require the canonical restaurant dine-in permission in addition to
// authentication and KYB status.
router.post('/tabs',                  protect, kybGate, dineInManage, ctrl.openTab);
router.post('/tabs/:tabId/items',     protect, kybGate, dineInManage, ctrl.addItem);
router.post('/tabs/:tabId/finalize',  protect, kybGate, dineInManage, ctrl.finalizeTab);
router.get('/tabs',                   protect, kybGate, dineInManage, ctrl.getOpenTabs);
router.post('/tabs/:tabId/default',   protect, kybGate, dineInManage, ctrl.reportDefault);

// Business guest lookup must also remain inside the business's dine-in
// permission boundary; otherwise any authenticated KYB business user could
// enumerate customers previously associated with a business.
router.get('/guests',                 protect, kybGate, dineInManage, ctrl.getGuests);
router.get('/guests/search',          protect, kybGate, dineInManage, ctrl.searchGuests);

// The waiter's phone (2026-12-08): the floor, my tables, confirm to the
// kitchen, serve from the pass. A waiter holds restaurant.floor.serve (or
// restaurant.dinein.manage); giving a table to another waiter needs
// restaurant.floor.assign. controllers/dineInFloorController.js.
const floor = require('../controllers/dineInFloorController');
const floorServe = requirePermission(['restaurant.floor.serve', 'restaurant.dinein.manage']);
const floorAssign = requirePermission('restaurant.floor.assign');
router.get('/floor',                                     protect, kybGate, floorServe, floor.getFloor);
router.get('/floor/attention',                           protect, kybGate, floorServe, floor.attention);
router.get('/floor/handovers', protect, kybGate, floorServe, floor.handovers);
router.post('/floor/handovers', protect, kybGate, floorServe, floor.offerHandover);
router.post('/floor/handovers/:id', protect, kybGate, floorServe, floor.decideHandover);
router.get('/floor/menu',                                protect, kybGate, floorServe, floor.getMenu);
router.post('/floor/tabs',                               protect, kybGate, floorServe, floor.openTable);
router.get('/floor/tabs/:tabId',                         protect, kybGate, floorServe, floor.getTable);
router.post('/floor/tabs/:tabId/claim',                  protect, kybGate, floorServe, floor.claim);
router.post('/floor/tabs/:tabId/release',                protect, kybGate, floorServe, floor.release);
router.post('/floor/tabs/:tabId/assign',                 protect, kybGate, floorAssign, floor.assign);
router.post('/floor/tabs/:tabId/items',                  protect, kybGate, floorServe, floor.addItem);
router.post('/floor/tabs/:tabId/lines/:lineId/remove',   protect, kybGate, floorServe, floor.takeOff);
router.post('/floor/tabs/:tabId/lines/:lineId/hold',     protect, kybGate, floorServe, floor.holdCourse);
router.post('/floor/tabs/:tabId/lines/:lineId/fire',     protect, kybGate, floorServe, floor.fireCourse);
router.post('/floor/tabs/:tabId/confirm',                protect, kybGate, floorServe, floor.confirm);
router.post('/floor/tabs/:tabId/tickets/:orderId/decline', protect, kybGate, floorServe, floor.decline);
router.post('/floor/tabs/:tabId/served',                 protect, kybGate, floorServe, floor.serve);
router.post('/floor/tabs/:tabId/party',                  protect, kybGate, floorServe, floor.setParty);
// Restaurant reports (2026-12-08): restaurant.reports.view, or the general
// analytics right.
router.get('/reports', protect, kybGate, requirePermission(['restaurant.reports.view', 'analytics.view']), floor.getReport);

// Table bookings (2026-12-08): controllers/tableBookingController.js.
// Business side first: the day's bookings, a booking taken by phone, seating
// the party (opens the tab), cancelling and no-shows. Reading needs a
// reservations or tables right (waiters see them too); changing them needs
// reservations.manage or restaurant.tables.manage.
const bookingCtrl = require('../controllers/tableBookingController');
const bookingsRead = requirePermission(['reservations.view', 'reservations.manage', 'restaurant.tables.manage', 'restaurant.floor.serve']);
const bookingsWrite = requirePermission(['reservations.manage', 'restaurant.tables.manage']);
router.get('/bookings/business',                 protect, kybGate, bookingsRead,  bookingCtrl.forDay);
router.post('/bookings/business',                protect, kybGate, bookingsWrite, bookingCtrl.bookForGuest);
router.post('/bookings/business/:id/confirm',    protect, kybGate, bookingsWrite, bookingCtrl.confirm);
router.post('/bookings/business/:id/arrive',     protect, kybGate, bookingsWrite, bookingCtrl.arrive);
router.post('/bookings/business/:id/cancel',     protect, kybGate, bookingsWrite, bookingCtrl.cancel);
router.post('/bookings/business/:id/no-show',    protect, kybGate, bookingsWrite, bookingCtrl.noShow);
// Guest side: the free times, booking, my bookings, and the app waitlist.
router.get('/bookings/slots',                    protect, bookingCtrl.slots);
router.get('/bookings/me',                       protect, bookingCtrl.mine);
router.post('/bookings',                         protectActive, bookingCtrl.book);
router.post('/bookings/:id/cancel',              protectActive, bookingCtrl.cancelMine);
router.get('/bookings/waitlist/me',              protect, bookingCtrl.myWaitlist);
router.post('/bookings/waitlist',                protectActive, bookingCtrl.joinWaitlist);
router.post('/bookings/waitlist/:id/leave',      protectActive, bookingCtrl.leaveWaitlist);

// Customer-side. This deliberately uses a distinct path from the KYB-gated
// business item endpoint so a customer can never be granted business access
// merely by reaching the same URL.
router.get('/my-tabs',                     protect, ctrl.getMyTabs);
// Table QR dine-in: the customer scanned the code on a table
// (https://azaman.tech/t/<token>) and opens, or rejoins, their tab there. The
// business must have switched on selfServiceDineIn; the same suspension and
// KYB refusals as the staff open-tab apply (services/dineInTableScanService).
// Rate-limited per person by the generalLimiter on the /api/dine-in mount.
router.post('/tables/:token/join',         protect, ctrl.joinTable);
router.post('/tables/confirm',             protect, ctrl.confirmTable);
router.post('/tabs/:tabId/customer-items', protect, ctrl.addCustomerItem);
router.get('/tabs/:tabId',                 protect, ctrl.getTab);
router.post('/tabs/:tabId/request-bill',   protect, ctrl.requestBill);
router.post('/tabs/:tabId/pay',            protect, requireKyc('pay'), require2FA(), ctrl.confirmAndPay);

module.exports = router;
