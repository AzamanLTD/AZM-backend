// config/permissionTemplates.js
// =============================================================================
// AZM Business Portal — Permission Template System
//
// Exhaustive permission key catalog and role templates. Every action in
// modules 01–09 maps to a permission key. Templates define sensible defaults
// per role; owners can fine-tune per employee.
//
// Permission keys follow a dotted convention: `<module>.<action>`
// =============================================================================

// ── Permission Keys (exhaustive) ─────────────────────────────────────────────
// Grouped by module for UI rendering. Each key is a string that gets stored
// in BusinessEmployee.permissions[].
const PERMISSION_KEYS = {
  governance: [
    { key: 'settings.manage',        label: 'Manage business settings',  module: 'Governance' },
    { key: 'locations.manage',        label: 'Manage locations',          module: 'Governance' },
    { key: 'audit.view',              label: 'View activity log',         module: 'Governance' },
    { key: 'devices.manage',          label: 'Pair staff phones to the portal and end them', module: 'Governance' },
  ],
  employees: [
    { key: 'employees.view',          label: 'View employees',            module: 'Workforce' },
    { key: 'employees.create',        label: 'Add employees',             module: 'Workforce' },
    { key: 'employees.update',        label: 'Edit employees',            module: 'Workforce' },
    { key: 'employees.terminate',     label: 'Terminate employees',       module: 'Workforce' },
    { key: 'employees.permissions',   label: 'Change permissions',         module: 'Workforce' },
  ],
  shifts: [
    { key: 'shifts.view',             label: 'View schedules',            module: 'Workforce' },
    { key: 'shifts.create',           label: 'Create shifts',            module: 'Workforce' },
    { key: 'shifts.publish',          label: 'Publish schedules',        module: 'Workforce' },
    { key: 'shifts.update',           label: 'Edit shifts',              module: 'Workforce' },
    { key: 'shifts.delete',           label: 'Delete shifts',            module: 'Workforce' },
    { key: 'shifts.approve_swap',     label: 'Approve shift swaps',       module: 'Workforce' },
    { key: 'shifts.approve_timeoff',  label: 'Approve time-off',          module: 'Workforce' },
  ],
  payroll: [
    { key: 'payroll.view',            label: 'View payroll',             module: 'Workforce' },
    { key: 'payroll.process',         label: 'Process payroll',           module: 'Workforce' },
    { key: 'payroll.disburse',        label: 'Disburse payroll',          module: 'Workforce' },
    { key: 'ewa.manage',              label: 'Manage EWA',               module: 'Workforce' },
    { key: 'ewa.approve',             label: 'Approve EWA requests',      module: 'Workforce' },
  ],
  feedback: [
    { key: 'feedback.give',           label: 'Give feedback',            module: 'Workforce' },
    { key: 'feedback.view',           label: 'View feedback',            module: 'Workforce' },
  ],
  hotels: [
    { key: 'hotel.rooms.view',        label: 'View rooms',               module: 'Hotels' },
    { key: 'hotel.rooms.manage',      label: 'Manage rooms',             module: 'Hotels' },
    { key: 'hotel.rates.manage',      label: 'Manage rate calendar',     module: 'Hotels' },
    { key: 'hotel.front_desk.manage', label: 'Front desk operations',    module: 'Hotels' },
    { key: 'hotel.events.admit',      label: 'Admit event guests',       module: 'Hotels' },
    { key: 'hotel.housekeeping.manage', label: 'Manage housekeeping',   module: 'Hotels' },
    { key: 'hotel.housekeeping.inspect', label: 'Inspect housekeeping',  module: 'Hotels' },
    { key: 'hotel.guests.view',       label: 'View guests',              module: 'Hotels' },
    // The room bill (services/stayFolioService).
    { key: 'hotel.folio.view',        label: 'View room bills',          module: 'Hotels' },
    { key: 'hotel.folio.post',        label: 'Charge to a room',         module: 'Hotels' },
    { key: 'hotel.folio.settle',      label: 'Bring and settle room bills', module: 'Hotels' },
  ],
  restaurants: [
    { key: 'restaurant.menu.view',   label: 'View menu',                module: 'Restaurants' },
    { key: 'restaurant.menu.manage',  label: 'Manage menu',             module: 'Restaurants' },
    { key: 'restaurant.tables.manage', label: 'Manage tables/floor plan', module: 'Restaurants' },
    { key: 'restaurant.kitchen.view', label: 'View KDS',                module: 'Restaurants' },
    { key: 'restaurant.kitchen.manage', label: 'Manage kitchen orders', module: 'Restaurants' },
    { key: 'restaurant.inventory.view', label: 'View inventory',       module: 'Restaurants' },
    { key: 'restaurant.inventory.manage', label: 'Manage inventory',   module: 'Restaurants' },
    { key: 'restaurant.dinein.manage', label: 'Manage dine-in tabs',    module: 'Restaurants' },
    // The waiter's phone (2026-12-08): their tables, adding dishes, confirming
    // them to the kitchen and serving from the pass. Holders of
    // restaurant.dinein.manage keep doing all of this too.
    { key: 'restaurant.floor.serve',  label: 'Wait tables (my tables, confirm to kitchen, serve)', module: 'Restaurants' },
    { key: 'restaurant.floor.assign', label: 'Give tables to waiters',  module: 'Restaurants' },
    { key: 'restaurant.reports.view', label: 'See restaurant reports (covers, table turns, sellers, waiters)', module: 'Restaurants' },
  ],
  fuel: [
    { key: 'fuel.board.manage',      label: 'Say what fuel there is and its price', module: 'Fuel' },
  ],
  transit: [
    { key: 'transit.fleet.view',     label: 'View fleet',               module: 'Transit' },
    { key: 'transit.fleet.manage',    label: 'Manage fleet',             module: 'Transit' },
    { key: 'transit.trips.view',     label: 'View trips',               module: 'Transit' },
    { key: 'transit.trips.manage',    label: 'Manage trips',             module: 'Transit' },
    { key: 'transit.drivers.manage',  label: 'Manage drivers',           module: 'Transit' },
    { key: 'transit.manifests.view',  label: 'View manifests',           module: 'Transit' },
    { key: 'transit.manifests.manage', label: 'Manage boarding',        module: 'Transit' },
    // The station counter (2026-12-08): sell seats for cash, or hold them in
    // a passenger's name for them to pay in the app; print or SMS the ticket.
    { key: 'transit.counter.sell',   label: 'Sell tickets at the counter', module: 'Transit' },
    { key: 'transit.cargo.view',     label: 'View cargo',               module: 'Transit' },
    { key: 'transit.cargo.manage',   label: 'Manage cargo',             module: 'Transit' },
    { key: 'transit.maintenance.manage', label: 'Manage maintenance',   module: 'Transit' },
  ],
  bookings: [
    { key: 'reservations.view',      label: 'View reservations',        module: 'Bookings' },
    { key: 'reservations.manage',    label: 'Manage reservations',      module: 'Bookings' },
    { key: 'reservations.override_price', label: 'Override prices',     module: 'Bookings' },
    { key: 'orders.view',            label: 'View orders',              module: 'Bookings' },
    { key: 'orders.manage',          label: 'Manage orders',            module: 'Bookings' },
    { key: 'orders.refund',          label: 'Issue refunds',            module: 'Bookings' },
    { key: 'invoices.view',          label: 'View invoices',            module: 'Bookings' },
    { key: 'invoices.manage',        label: 'Manage invoices',          module: 'Bookings' },
    { key: 'invoices.void',          label: 'Void invoices',            module: 'Bookings' },
  ],
  finance: [
    { key: 'finance.view',           label: 'View finance',              module: 'Finance' },
    { key: 'finance.export',         label: 'Export financial reports',  module: 'Finance' },
    { key: 'finance.ledger.manage',  label: 'Manage ledger entries',     module: 'Finance' },
    { key: 'finance.payouts.manage', label: 'Manage payout destinations', module: 'Finance' },
  ],
  marketing: [
    { key: 'marketing.view',         label: 'View marketing',           module: 'Marketing' },
    { key: 'marketing.publish',      label: 'Publish ads/posts',        module: 'Marketing' },
    { key: 'marketing.promotions.manage', label: 'Manage promotions',   module: 'Marketing' },
    { key: 'reviews.view',           label: 'View reviews',             module: 'Marketing' },
    { key: 'reviews.respond',        label: 'Respond to reviews',       module: 'Marketing' },
    { key: 'showcase.manage',        label: 'Manage showcase',           module: 'Marketing' },
    { key: 'followers.broadcast',   label: 'Broadcast to followers',     module: 'Marketing' },
    // Customer chats are private: every active employee could read them.
    { key: 'customers.messages',     label: 'Read and answer customer messages', module: 'Marketing' },
    { key: 'storefront.manage',      label: 'Manage storefront',         module: 'Marketing' },
  ],
  notifications: [
    { key: 'notifications.view',     label: 'View notifications',       module: 'System' },
    { key: 'analytics.view',         label: 'View analytics',           module: 'System' },
  ],
  // r26/P1: the retail section of Business OS routes is business data
  // (suppliers, purchase orders, stock counts) — it needs real permission
  // keys, not a silent owner-only default.
  retail: [
    { key: 'retail.view',           label: 'View retail (suppliers, POs, stock)', module: 'Retail' },
    { key: 'retail.manage',         label: 'Manage retail (suppliers, POs, stock)', module: 'Retail' },
  ],
  // Product photos are a job of their own: the person who shoots and edits
  // the catalogue's pictures need not be able to change a price or a name.
  // This right covers product pictures and nothing else.
  catalogue: [
    { key: 'products.photos.manage', label: 'Take and edit product photos', module: 'Catalogue' },
  ],
  // Presence (2026-12-07): who is at the business now, and the Bluetooth
  // beacons that tell the app where a person is.
  presence: [
    { key: 'presence.view',           label: 'See who is here',          module: 'Presence' },
    { key: 'presence.beacons.manage', label: 'Manage beacons',           module: 'Presence' },
  ],
};

// Flatten for quick lookups
const ALL_KEYS = Object.values(PERMISSION_KEYS).flat().map(k => k.key);

// ── Role Templates ─────────────────────────────────────────────────────────
// Each template maps to a fixed set of permission keys. The OWNER template
// includes '*' which means "all permissions" in the resolver.
const ROLE_TEMPLATES = {
  OWNER: {
    label: 'Owner',
    description: 'Full access to everything. Cannot be assigned to non-owners.',
    permissions: ['*'],
    system: true,
  },
  GENERAL_MANAGER: {
    label: 'General Manager',
    description: 'Runs the whole business day to day, except deleting it and changing its billing.',
    permissions: [
      'locations.manage', 'audit.view', 'devices.manage',
      'employees.view', 'employees.create', 'employees.update', 'employees.terminate',
      'employees.permissions',
      'shifts.view', 'shifts.create', 'shifts.publish', 'shifts.update', 'shifts.delete',
      'shifts.approve_swap', 'shifts.approve_timeoff',
      'payroll.view', 'payroll.process',
      'ewa.manage', 'ewa.approve',
      'feedback.give', 'feedback.view',
      'hotel.rooms.view', 'hotel.rooms.manage', 'hotel.rates.manage',
      'hotel.front_desk.manage', 'hotel.housekeeping.manage', 'hotel.housekeeping.inspect',
      'hotel.guests.view',
      'hotel.folio.view', 'hotel.folio.post', 'hotel.folio.settle',
      'restaurant.menu.view', 'restaurant.menu.manage', 'restaurant.tables.manage',
      'restaurant.kitchen.view', 'restaurant.kitchen.manage',
      'restaurant.inventory.view', 'restaurant.inventory.manage', 'restaurant.dinein.manage',
      'restaurant.floor.serve', 'restaurant.floor.assign', 'restaurant.reports.view',
      'transit.fleet.view', 'transit.fleet.manage', 'transit.trips.view', 'transit.trips.manage',
      'transit.drivers.manage', 'transit.manifests.view', 'transit.manifests.manage',
      'transit.counter.sell',
      'transit.cargo.view', 'transit.cargo.manage', 'transit.maintenance.manage',
      'fuel.board.manage',
      'reservations.view', 'reservations.manage', 'reservations.override_price',
      'orders.view', 'orders.manage', 'orders.refund',
      'invoices.view', 'invoices.manage', 'invoices.void',
      'finance.view', 'finance.export', 'finance.ledger.manage',
      'marketing.view', 'marketing.publish', 'marketing.promotions.manage',
      'reviews.view', 'reviews.respond', 'showcase.manage', 'followers.broadcast', 'storefront.manage',
      'customers.messages',
      'notifications.view', 'analytics.view',
      // A manager of a shop runs its stock too (the template had no retail
      // rights at all).
      'retail.view', 'retail.manage',
      'presence.view', 'presence.beacons.manage',
    ],
    system: true,
  },
  BRANCH_MANAGER: {
    label: 'Branch Manager',
    description: 'Leads the daily work: shifts, orders, bookings and customers. Sees the whole business, not one branch.',
    permissions: [
      'devices.manage',
      'employees.view', 'employees.create', 'employees.update',
      'shifts.view', 'shifts.create', 'shifts.publish', 'shifts.update',
      'shifts.approve_swap', 'shifts.approve_timeoff',
      'payroll.view',
      'feedback.give', 'feedback.view',
      'hotel.rooms.view', 'hotel.rooms.manage',
      'hotel.front_desk.manage', 'hotel.housekeeping.manage',
      'hotel.guests.view',
      'hotel.folio.view', 'hotel.folio.post', 'hotel.folio.settle',
      'restaurant.menu.view', 'restaurant.tables.manage',
      'restaurant.kitchen.view', 'restaurant.inventory.view',
      'restaurant.floor.serve', 'restaurant.floor.assign', 'restaurant.reports.view',
      'transit.fleet.view', 'transit.trips.view', 'transit.manifests.view',
      'transit.cargo.view',
      'fuel.board.manage',
      'reservations.view', 'reservations.manage',
      'orders.view', 'orders.manage',
      'invoices.view', 'invoices.manage',
      'finance.view',
      'marketing.view', 'reviews.view', 'reviews.respond', 'storefront.manage',
      'customers.messages',
      'notifications.view', 'analytics.view',
      'presence.view', 'presence.beacons.manage',
    ],
    system: true,
  },
  FRONT_DESK: {
    label: 'Front Desk',
    description: 'Reception staff — check-ins, reservations, guest management.',
    permissions: [
      'shifts.view',
      'reservations.view', 'reservations.manage',
      'hotel.rooms.view',
      'hotel.front_desk.manage',
      'hotel.guests.view',
      'hotel.folio.view', 'hotel.folio.post', 'hotel.folio.settle',
      'orders.view', 'orders.manage',
      'invoices.view',
      'customers.messages',
      'notifications.view',
      'presence.view',
    ],
    system: true,
  },
  HOUSEKEEPING_LEAD: {
    label: 'Housekeeping Lead',
    description: 'Manages housekeeping tasks and inspections.',
    permissions: [
      'shifts.view',
      'hotel.rooms.view',
      'hotel.housekeeping.manage', 'hotel.housekeeping.inspect',
      'notifications.view',
    ],
    system: true,
  },
  KITCHEN_LEAD: {
    label: 'Kitchen Lead',
    description: 'Manages kitchen orders and menu items.',
    permissions: [
      'shifts.view',
      'restaurant.menu.view',
      'restaurant.kitchen.view', 'restaurant.kitchen.manage',
      'restaurant.inventory.view',
      'notifications.view',
    ],
    system: true,
  },
  SERVER: {
    label: 'Server',
    description: 'Takes orders, runs dine-in tabs, confirms dishes to the kitchen and serves from the pass.',
    permissions: [
      'shifts.view',
      'restaurant.menu.view',
      'restaurant.dinein.manage',
      'restaurant.floor.serve',
      // Sees the kitchen board: dishes waiting for confirmation, and dishes
      // ready on the pass.
      'restaurant.kitchen.view',
      'restaurant.tables.manage',
      'orders.view',
      'notifications.view',
      'presence.view',
    ],
    system: true,
  },
  CASHIER: {
    label: 'Cashier',
    description: 'Restaurant till: settles tabs, takes counter sales, confirms dishes to the kitchen.',
    permissions: [
      'shifts.view',
      'restaurant.menu.view',
      'restaurant.dinein.manage',
      'restaurant.kitchen.view',
      'orders.view', 'orders.manage',
      // A fuel station's cashier says what the station has.
      'fuel.board.manage',
      'invoices.view',
      'notifications.view',
    ],
    system: true,
  },
  DRIVER: {
    label: 'Driver',
    description: 'Views trip assignments and manages manifests.',
    permissions: [
      'shifts.view',
      'transit.trips.view',
      'transit.manifests.view', 'transit.manifests.manage',
      'transit.cargo.view',
      'notifications.view',
    ],
    system: true,
  },
  TICKET_AGENT: {
    label: 'Ticket agent',
    description: 'Sells coach tickets at the station, answers reservations and takes parcels.',
    permissions: [
      'shifts.view',
      'transit.trips.view',
      'transit.manifests.view',
      'transit.counter.sell',
      'transit.cargo.view', 'transit.cargo.manage',
      'notifications.view',
    ],
    system: true,
  },
  ACCOUNTANT: {
    label: 'Accountant',
    description: 'Finance and payroll management. No operational access.',
    permissions: [
      'finance.view', 'finance.export', 'finance.ledger.manage',
      'payroll.view', 'payroll.process',
      'invoices.view', 'invoices.manage',
      'orders.view',
      'notifications.view',
      'audit.view',
    ],
    system: true,
  },
  MARKETER: {
    label: 'Marketer',
    description: 'Marketing, promotions, reviews, and showcase.',
    permissions: [
      'marketing.view', 'marketing.publish', 'marketing.promotions.manage',
      'reviews.view', 'reviews.respond',
      'showcase.manage', 'followers.broadcast', 'storefront.manage',
      'customers.messages',
      'notifications.view',
    ],
    system: true,
  },
};

// ── Legacy alias normalization (Module 01) ───────────────────────────────────
// EmployeeService historically seeded BusinessEmployee.permissions[] with a
// legacy snake_case vocabulary ("manage_employees", "view_finance", ...) while
// every requirePermission(...) route checks dotted keys ("employees.manage",
// "finance.view", ...). Rows written before Module 01 keep working: each
// legacy string is resolved to its dotted equivalent(s). Unknown strings are
// preserved as-is (harmless — they simply never match a route key).
const LEGACY_ALIASES = {
  '*': ['*'],
  // Retired 28 Nov 2026: 'Manage portal access' duplicated 'Change
  // permissions' (employees.permissions) and no route ever checked it. A
  // stored copy normalizes to nothing, so it grants nothing and does not
  // block later edits to that person's permissions.
  'team_access.manage': [],
  manage_employees: ['employees.view', 'employees.create', 'employees.update', 'employees.terminate'],
  view_finance: ['finance.view'],
  process_payroll: ['payroll.process'],
  manage_shifts: ['shifts.view', 'shifts.create', 'shifts.update'],
  manage_operations: ['storefront.manage'],
  approve_swaps: ['shifts.approve_swap'],
  approve_timeoff: ['shifts.approve_timeoff'],
  view_ledger: ['finance.view'],
  create_ledger_entry: ['finance.ledger.manage'],
  view_own_shifts: ['shifts.view'],
  scan_boarding: ['transit.manifests.manage'],
  update_housekeeping: ['hotel.housekeeping.manage'],
  take_orders: ['orders.manage'],
  send_kitchen_order: ['orders.manage'],
  update_kitchen_order: ['restaurant.kitchen.manage'],
  manage_reservations: ['reservations.manage'],
  check_in_guest: ['hotel.front_desk.manage'],
  assist_guest: ['hotel.guests.view'],
  // legacy worker self-service keys ("request_swap", "request_timeoff",
  // "clock_in_out") gate no requirePermission route and intentionally map to
  // nothing — worker self-service routes are authenticated, not permissioned.
};

// Normalize one permission string into dotted-key space. Returns an array
// (aliases expand; unknown strings pass through unchanged).
const expandPermission = (p) => (LEGACY_ALIASES[p] ? [...LEGACY_ALIASES[p]] : [p]);

// Normalize a whole permissions[] set: expand legacy aliases, dedupe, keep '*'.
const normalizePermissions = (perms) => {
  if (!Array.isArray(perms)) return [];
  const out = new Set();
  for (const p of perms) {
    for (const dotted of expandPermission(String(p))) out.add(dotted);
  }
  if (out.has('*')) return ['*'];
  return Array.from(out);
};

// ── Employee-role templates (Module 01) ──────────────────────────────────────
// ROLE_TEMPLATES above describes PORTAL ROLES (General Manager, Branch
// Manager, Front Desk, ...) used by the permission-templates API. But
// BusinessEmployee.role is the EmployeeRole enum (MANAGER, SUPERVISOR, STAFF,
// DRIVER, HOUSEKEEPER, WAITER, CHEF, RECEPTIONIST, CONCIERGE, SECURITY).
// resolvePermissions() looks templates up BY EMPLOYEE ROLE, so every enum
// value needs a real template here — otherwise only OWNER and wildcard
// employees ever pass a permission check.
const EMPLOYEE_ROLE_TEMPLATES = {
  OWNER: ROLE_TEMPLATES.OWNER,
  MANAGER: { ...ROLE_TEMPLATES.GENERAL_MANAGER },
  SUPERVISOR: { ...ROLE_TEMPLATES.BRANCH_MANAGER },
  STAFF: {
    label: 'Staff',
    description: 'Self-service worker surfaces.',
    permissions: ['shifts.view', 'feedback.give', 'feedback.view', 'notifications.view'],
    system: true,
  },
  DRIVER: {
    label: 'Driver',
    description: 'Transit crew: view trips and manifests, scan boarding.',
    permissions: ['shifts.view', 'transit.trips.view', 'transit.manifests.view', 'transit.manifests.manage', 'feedback.give', 'feedback.view'],
    system: true,
  },
  HOUSEKEEPER: {
    label: 'Housekeeper',
    description: 'Hotel housekeeping execution surface.',
    permissions: ['shifts.view', 'hotel.rooms.view', 'hotel.housekeeping.manage', 'feedback.give', 'feedback.view'],
    system: true,
  },
  WAITER: {
    label: 'Waiter',
    description: 'Restaurant floor: tables, menu, order entry.',
    // A waiter opens and runs table tabs (dine-in) and seats guests (tables);
    // without these a default waiter could not take a table's order.
    // restaurant.kitchen.view: the kitchen board, so a waiter sees the dishes
    // waiting for their confirmation and the dishes ready on the pass
    // (confirming and serving need only restaurant.dinein.manage).
    // restaurant.floor.serve: the waiter's phone (my tables, confirm, serve).
    permissions: ['shifts.view', 'restaurant.menu.view', 'orders.view', 'orders.manage', 'restaurant.dinein.manage', 'restaurant.floor.serve', 'restaurant.tables.manage', 'restaurant.kitchen.view', 'feedback.give', 'feedback.view', 'presence.view'],
    system: true,
  },
  CHEF: {
    label: 'Chef',
    description: 'Kitchen display and kitchen order management.',
    permissions: ['shifts.view', 'restaurant.kitchen.view', 'restaurant.kitchen.manage', 'restaurant.inventory.view', 'feedback.give', 'feedback.view'],
    system: true,
  },
  // The restaurant till. Templates seed a new employee's rights only; a
  // manager can still give or take any right within their own (the
  // delegation ceiling in services/businessOS/employeeService.js).
  CASHIER: {
    label: 'Cashier',
    description: 'Restaurant till: settles tabs, takes counter sales, confirms dishes to the kitchen.',
    // hotel.folio.post: at a hotel's restaurant, the till charges a table
    // to a guest's room.
    permissions: ['shifts.view', 'restaurant.menu.view', 'restaurant.dinein.manage', 'restaurant.kitchen.view', 'orders.view', 'orders.manage', 'invoices.view', 'notifications.view', 'feedback.give', 'feedback.view', 'hotel.folio.post', 'fuel.board.manage'],
    system: true,
  },
  RECEPTIONIST: {
    label: 'Receptionist',
    description: 'Front desk: reservations, check-in, guest view.',
    permissions: ['shifts.view', 'reservations.view', 'reservations.manage', 'hotel.front_desk.manage', 'hotel.guests.view', 'hotel.folio.view', 'hotel.folio.post', 'hotel.folio.settle', 'customers.messages', 'feedback.give', 'feedback.view', 'presence.view'],
    system: true,
  },
  CONCIERGE: {
    label: 'Concierge',
    description: 'Guest assistance surface.',
    permissions: ['shifts.view', 'hotel.guests.view', 'hotel.front_desk.manage', 'customers.messages', 'feedback.give', 'feedback.view'],
    system: true,
  },
  SECURITY: {
    label: 'Security',
    description: 'Self-service worker surfaces.',
    permissions: ['shifts.view', 'feedback.give', 'feedback.view'],
    system: true,
  },
};

module.exports = {
  PERMISSION_KEYS,
  ALL_KEYS,
  ROLE_TEMPLATES,
  EMPLOYEE_ROLE_TEMPLATES,
  LEGACY_ALIASES,
  expandPermission,
  normalizePermissions,
  // r26: assignable employee roles — the EmployeeRole enum minus OWNER
  // (owner authority derives from business ownership, never from a row).
  ASSIGNABLE_EMPLOYEE_ROLES: Object.keys(EMPLOYEE_ROLE_TEMPLATES).filter((r) => r !== 'OWNER'),
  // r26: the full canonical catalog, for delegation validation.
  ALL_PERMISSION_KEYS: ALL_KEYS,
};

