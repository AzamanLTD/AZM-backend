// config/permissionWords.js
// =============================================================================
// The words for roles and rights that people read, in the app and the portal
// alike. The rights themselves are in config/permissionTemplates.js; nothing
// here gives anybody anything.
//
// A right or role without words of its own still reads well: it takes the
// label written beside it in the catalog and the group of its neighbours,
// never its code. __tests__/permission-words.test.js checks every one.
//
// `suits` lists the kinds of business (BusinessCategory) a role or a group is
// for; null means every kind.
// =============================================================================
'use strict';

const { PERMISSION_KEYS, EMPLOYEE_ROLE_TEMPLATES, ASSIGNABLE_EMPLOYEE_ROLES } = require('./permissionTemplates');

const EAT = 'FOOD_BEVERAGE';
const SHOP = 'RETAIL';
const STAY = 'HOSPITALITY';
const RIDE = 'LOGISTICS';
const FUEL = 'FUEL';

const GROUPS = Object.freeze([
    { id: 'ORDERS', label: 'Orders and tables', suits: null },
    { id: 'KITCHEN', label: 'Kitchen', suits: [EAT, STAY] },
    { id: 'STOCK', label: 'Stock and products', suits: [EAT, SHOP, STAY, FUEL] },
    { id: 'ROOMS', label: 'Rooms', suits: [STAY] },
    { id: 'TRIPS', label: 'Trips and vehicles', suits: [RIDE] },
    { id: 'MONEY', label: 'Money', suits: null },
    { id: 'PEOPLE', label: 'People and shifts', suits: null },
    { id: 'BUSINESS', label: 'Business settings', suits: null },
]);

const right = (group, label, sentence) => ({ group, label, sentence });
const RIGHTS = Object.freeze({
    // Business settings
    'settings.manage': right('BUSINESS', 'Change business settings', 'Change the name, hours and other settings of the business.'),
    'locations.manage': right('BUSINESS', 'Manage branches', 'Add and change the places the business works from.'),
    'audit.view': right('BUSINESS', 'See who did what', 'Read the record of changes made by staff.'),
    'devices.manage': right('BUSINESS', 'Connect staff phones', 'Connect a phone to the web portal as a scanner, and disconnect it.'),
    'storefront.manage': right('BUSINESS', 'Change the public page', 'Change what customers see on the page of the business.'),
    'showcase.manage': right('BUSINESS', 'Manage photos and stories', 'Add and remove what is shown on the public page.'),
    'marketing.view': right('BUSINESS', 'See marketing', 'See adverts, posts and how they do.'),
    'marketing.publish': right('BUSINESS', 'Post for the business', 'Publish adverts and posts in the name of the business.'),
    'marketing.promotions.manage': right('BUSINESS', 'Manage offers', 'Create, change and stop discounts and offers.'),
    'followers.broadcast': right('BUSINESS', 'Message all followers', 'Send one message to everybody who follows the business.'),
    'reviews.view': right('BUSINESS', 'Read reviews', 'Read what customers wrote.'),
    'reviews.respond': right('BUSINESS', 'Answer reviews', 'Answer reviews in the name of the business.'),
    'customers.messages': right('BUSINESS', 'Chat with customers', 'Read and answer messages from customers.'),
    'notifications.view': right('BUSINESS', 'See business notices', 'See the notices sent to the business.'),
    'analytics.view': right('BUSINESS', 'See how the business does', 'See visits, sales and other figures.'),
    'presence.view': right('BUSINESS', 'See who is here', 'See which customers are at the business now.'),
    'presence.beacons.manage': right('BUSINESS', 'Manage location beacons', 'Set up the small devices that show who is at the business.'),
    // People and shifts
    'employees.view': right('PEOPLE', 'See the team', 'See who works here and what they do.'),
    'employees.create': right('PEOPLE', 'Add people', 'Add somebody to the team and bring back somebody who left.'),
    'employees.update': right('PEOPLE', 'Edit people', 'Change titles, notes and clock-in PINs.'),
    'employees.terminate': right('PEOPLE', 'Pause and remove people', 'Pause, resume and remove people on the team.'),
    'employees.permissions': right('PEOPLE', 'Change roles and rights', 'Decide what each person may do, up to what they may do themselves.'),
    'shifts.view': right('PEOPLE', 'See shifts', 'See who works when.'),
    'shifts.create': right('PEOPLE', 'Add shifts', 'Plan new shifts for the team.'),
    'shifts.publish': right('PEOPLE', 'Plan many shifts at once', 'Plan a whole pattern of shifts together.'),
    'shifts.update': right('PEOPLE', 'Change shifts', 'Move a shift, give it to somebody else, or correct a forgotten clock-out.'),
    'shifts.delete': right('PEOPLE', 'Delete shifts', 'Take a planned shift away.'),
    'shifts.approve_swap': right('PEOPLE', 'Answer shift changes', 'Approve or refuse when staff cover for each other.'),
    'shifts.approve_timeoff': right('PEOPLE', 'Answer time off', 'Approve or refuse requests for time off.'),
    'feedback.give': right('PEOPLE', 'Give feedback', 'Write feedback for colleagues.'),
    'feedback.view': right('PEOPLE', 'Read feedback', 'Read feedback about the team.'),
    // Money
    'payroll.view': right('MONEY', 'See pay', 'See what each person earns and their payslips.'),
    'payroll.process': right('MONEY', 'Set and work out pay', "Set what people earn and work out each month's pay."),
    'payroll.disburse': right('MONEY', 'Pay wages', 'Mark wages as paid, and send pay to the team once paying through Azaman is open.'),
    'ewa.manage': right('MONEY', 'Manage early pay', 'Decide who may take part of their pay early.'),
    'ewa.approve': right('MONEY', 'Answer early pay', 'Approve or refuse requests for early pay.'),
    'orders.refund': right('MONEY', 'Give refunds', 'Give a customer their money back.'),
    'invoices.view': right('MONEY', 'See bills', 'See bills and whether they are paid.'),
    'invoices.manage': right('MONEY', 'Make bills', 'Make, change and send bills.'),
    'invoices.void': right('MONEY', 'Cancel bills', 'Cancel a bill that was already made.'),
    'finance.view': right('MONEY', 'See money', 'See what came in and what went out.'),
    'finance.export': right('MONEY', 'Download money reports', 'Download the figures as a file.'),
    'finance.ledger.manage': right('MONEY', 'Write down money', 'Record income and costs by hand.'),
    'finance.payouts.manage': right('MONEY', 'Change where money goes', 'Change the accounts the business is paid into.'),
    // Orders and tables
    'orders.view': right('ORDERS', 'See orders', 'See orders from customers.'),
    'orders.manage': right('ORDERS', 'Work on orders', 'Take, move forward and finish orders.'),
    'reservations.view': right('ORDERS', 'See bookings', 'See who has booked and when.'),
    'reservations.manage': right('ORDERS', 'Work on bookings', 'Take, change and cancel bookings.'),
    'reservations.override_price': right('ORDERS', 'Change a booking price', 'Charge another price than the usual one for a booking.'),
    'restaurant.tables.manage': right('ORDERS', 'Manage tables', 'Set out the tables and seat guests.'),
    'restaurant.dinein.manage': right('ORDERS', 'Run table bills', 'Open, change and close the bill of a table.'),
    'restaurant.floor.serve': right('ORDERS', 'Wait tables', 'Take orders at their own tables, send them to the kitchen and serve.'),
    'restaurant.floor.assign': right('ORDERS', 'Give tables to waiters', 'Decide which waiter looks after which table.'),
    'restaurant.reports.view': right('ORDERS', 'See restaurant reports', 'See guests served, best sellers and how waiters do.'),
    // Kitchen
    'restaurant.kitchen.view': right('KITCHEN', 'See the kitchen board', 'See what the kitchen has to make.'),
    'restaurant.kitchen.manage': right('KITCHEN', 'Work the kitchen board', 'Start dishes and mark them ready.'),
    // Stock and products
    'restaurant.menu.view': right('STOCK', 'See the menu', 'See dishes and prices.'),
    'restaurant.menu.manage': right('STOCK', 'Change the menu', 'Add and change dishes and prices.'),
    'restaurant.inventory.view': right('STOCK', 'See stock', 'See what is in store and what runs low.'),
    'restaurant.inventory.manage': right('STOCK', 'Change stock', 'Count stock, add deliveries and write off waste.'),
    'retail.view': right('STOCK', 'See shop stock', 'See suppliers, purchases and stock.'),
    'retail.manage': right('STOCK', 'Manage shop stock', 'Order from suppliers, receive goods and count stock.'),
    'products.photos.manage': right('STOCK', 'Take product photos', 'Take and edit pictures of products, and nothing else about them.'),
    'fuel.board.manage': right('STOCK', 'Say what fuel there is', 'Tell drivers which fuel the station has and what it costs.'),
    // Rooms
    'hotel.rooms.view': right('ROOMS', 'See rooms', 'See rooms and which are free.'),
    'hotel.rooms.manage': right('ROOMS', 'Manage rooms', 'Add and change rooms.'),
    'hotel.rates.manage': right('ROOMS', 'Set room prices', 'Set the price of rooms for each day.'),
    'hotel.front_desk.manage': right('ROOMS', 'Work the front desk', 'Check guests in and out.'),
    'hotel.events.admit': right('ROOMS', 'Admit event guests', 'Scan passes and see attendance counts for events at this hotel.'),
    'hotel.housekeeping.manage': right('ROOMS', 'Clean rooms', 'Take cleaning tasks and finish them.'),
    'hotel.housekeeping.inspect': right('ROOMS', 'Check cleaned rooms', 'Look over a cleaned room and pass it.'),
    'hotel.guests.view': right('ROOMS', 'See guests', 'See who is staying.'),
    'hotel.folio.view': right('ROOMS', 'See room bills', 'See what is on the bill of a room.'),
    'hotel.folio.post': right('ROOMS', 'Charge to a room', 'Put something on the bill of a room.'),
    'hotel.folio.settle': right('ROOMS', 'Close room bills', 'Bring the bill of a room to the guest and close it.'),
    // Trips and vehicles
    'transit.fleet.view': right('TRIPS', 'See vehicles', 'See the vehicles of the business.'),
    'transit.fleet.manage': right('TRIPS', 'Manage vehicles', 'Add and change vehicles.'),
    'transit.trips.view': right('TRIPS', 'See trips', 'See planned and running trips.'),
    'transit.trips.manage': right('TRIPS', 'Plan trips', 'Add, change and cancel trips.'),
    'transit.drivers.manage': right('TRIPS', 'Manage drivers', 'Decide who drives which trip.'),
    'transit.manifests.view': right('TRIPS', 'See passengers', 'See who is on a trip.'),
    'transit.manifests.manage': right('TRIPS', 'Board passengers', 'Check tickets and let passengers on.'),
    'transit.counter.sell': right('TRIPS', 'Sell tickets', 'Sell seats at the station.'),
    'transit.cargo.view': right('TRIPS', 'See parcels', 'See parcels sent with a trip.'),
    'transit.cargo.manage': right('TRIPS', 'Handle parcels', 'Take in and hand over parcels.'),
    'transit.maintenance.manage': right('TRIPS', 'Look after vehicles', 'Record repairs and services of vehicles.'),
});

const role = (label, sentence, suits = null) => ({ label, sentence, suits });
const ROLES = Object.freeze({
    MANAGER: role('Manager', 'They run the whole business day to day: people, orders, stock and money records.'),
    SUPERVISOR: role('Supervisor', 'They lead the day: shifts, orders, bookings and customers. They see pay but do not set it.'),
    STAFF: role('Staff', 'They see their shifts, ask for time off and give feedback. Add single rights if they need more.'),
    CASHIER: role('Cashier', 'They work the till: take orders, close bills and see invoices.', [EAT, SHOP, STAY, FUEL]),
    WAITER: role('Waiter', 'They take orders, serve tables and see the kitchen board.', [EAT, STAY]),
    CHEF: role('Chef', 'They work the kitchen board and see the stock.', [EAT, STAY]),
    RECEPTIONIST: role('Receptionist', 'They take bookings, check guests in and out and handle room bills.', [STAY]),
    HOUSEKEEPER: role('Housekeeper', 'They see the rooms and do the cleaning tasks.', [STAY]),
    CONCIERGE: role('Concierge', 'They help guests at the front desk and answer their messages.', [STAY]),
    DRIVER: role('Driver', 'They see their trips and board passengers.', [RIDE]),
    SECURITY: role('Security', 'They see their shifts and give feedback.'),
});

// Where a right without words of its own belongs: with its neighbours.
const GROUP_OF_MODULE = Object.freeze({
    governance: 'BUSINESS', employees: 'PEOPLE', shifts: 'PEOPLE', payroll: 'MONEY', feedback: 'PEOPLE', hotels: 'ROOMS',
    restaurants: 'ORDERS', transit: 'TRIPS', bookings: 'ORDERS', finance: 'MONEY', marketing: 'BUSINESS', notifications: 'BUSINESS',
    retail: 'STOCK', catalogue: 'STOCK', presence: 'BUSINESS',
});

const asSentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Every right of the catalog in words: [{ key, label, group, sentence }] */
function rightsInWords() {
    return Object.entries(PERMISSION_KEYS).flatMap(([module, keys]) => keys.map(({ key, label }) => ({
        key,
        ...(RIGHTS[key] || { group: GROUP_OF_MODULE[module] || 'BUSINESS', label, sentence: asSentence(label) }),
    })));
}

/** Every role a person can be given: [{ role, label, sentence, suits, permissions }] */
function rolesInWords() {
    return ASSIGNABLE_EMPLOYEE_ROLES.map((name) => {
        const template = EMPLOYEE_ROLE_TEMPLATES[name];
        const words = ROLES[name] || { label: template.label, sentence: asSentence(template.description), suits: null };
        return { role: name, ...words, permissions: template.permissions };
    });
}

/** "Waiter" for WAITER; never the code. */
const roleLabel = (name) => ROLES[name]?.label || EMPLOYEE_ROLE_TEMPLATES[name]?.label || 'Staff';

module.exports = { GROUPS, RIGHTS, ROLES, rightsInWords, rolesInWords, roleLabel };
