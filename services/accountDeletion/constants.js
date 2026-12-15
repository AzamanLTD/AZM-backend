// services/accountDeletion/constants.js
// =============================================================================
// Shared names for account deletion: request states, the reasons a person may
// give, and the codes of the things that stop a deletion. One place, so the
// routes, the worker, the tests and the app agree.
// =============================================================================
'use strict';

const STATUS = Object.freeze({
    PENDING: 'PENDING',       // waiting: in the grace period, or past it and waiting for a blocker to clear
    PROCESSING: 'PROCESSING', // claimed by the worker; erased or rolled back as one transaction
    CANCELLED: 'CANCELLED',
    COMPLETED: 'COMPLETED',
});

// The only states in which a request is "open": it holds activeKey, so a person
// has at most one.
const OPEN_STATUSES = Object.freeze([STATUS.PENDING, STATUS.PROCESSING]);

// Never free text: a person's own words are not stored on the request.
const REASON_CODES = Object.freeze([
    'NOT_USING', 'PRIVACY', 'TOO_MANY_NOTIFICATIONS', 'FOUND_ALTERNATIVE', 'DUPLICATE_ACCOUNT', 'OTHER',
]);

const DEFAULT_GRACE_DAYS = 30;
const MIN_GRACE_DAYS = 7;
const MAX_GRACE_DAYS = 90;

// A worker that claimed a request and died: after this long it is put back.
// Safe because an erasure is one transaction, so it either committed or left nothing.
const STALE_PROCESSING_MS = 30 * 60 * 1000;
// A request held back by a blocker, or that failed, is looked at again after this.
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_BATCH = 20;

// Rules that decide when something no longer holds an account back. Each is a
// number of days, so support can quote it.
const RULES = Object.freeze({
    // A delivered order the customer never confirmed counts as finished after this long
    // (the same window the order's own auto-confirmation allows for a dispute).
    DELIVERED_AUTO_CONFIRM_DAYS: 14,
    // A partly paid payroll record blocks while it is recent; the unpaid remainder stays owed
    // on the retained record, and is the business's to settle.
    PARTIAL_PAYROLL_DAYS: 60,
    // A deposit that has been pending longer than this is treated as abandoned by its provider.
    PENDING_DEPOSIT_DAYS: 7,
    // A money request nobody answered in this long no longer holds the account.
    STALE_MONEY_REQUEST_DAYS: 30,
});

// A failing request is looked at daily. After ALERT_AFTER_FAILURES it is reported to
// the people who run the platform; after MAX_FAILURES it stops retrying by itself.
const ALERT_AFTER_FAILURES = 5;
const MAX_FAILURES = 30;

const BLOCKER = Object.freeze({
    STAFF_ACCOUNT: 'STAFF_ACCOUNT',
    ACCOUNT_RESTRICTED: 'ACCOUNT_RESTRICTED',
    WALLET_BALANCE: 'WALLET_BALANCE',
    ESCROW_HELD: 'ESCROW_HELD',
    OPEN_TRADES: 'OPEN_TRADES',
    OPEN_ORDERS: 'OPEN_ORDERS',
    OPEN_TABS: 'OPEN_TABS',
    ACTIVE_BOOKINGS: 'ACTIVE_BOOKINGS',
    PENDING_WITHDRAWALS: 'PENDING_WITHDRAWALS',
    UNSETTLED_PAYOUTS: 'UNSETTLED_PAYOUTS',
    ACTIVE_SUSU: 'ACTIVE_SUSU',
    PENDING_TRANSFERS: 'PENDING_TRANSFERS',
    UNPAID_INVOICES: 'UNPAID_INVOICES',
    SAVINGS_BALANCE: 'SAVINGS_BALANCE',
    AZM_STAKED: 'AZM_STAKED',
    OPEN_EXCHANGE_ORDERS: 'OPEN_EXCHANGE_ORDERS',
    BUSINESS_OBLIGATIONS: 'BUSINESS_OBLIGATIONS',
    OPEN_SHARED_VAULTS: 'OPEN_SHARED_VAULTS',
    OPEN_SPLIT_BILLS: 'OPEN_SPLIT_BILLS',
    OPEN_MONEY_TICKETS: 'OPEN_MONEY_TICKETS',
    OPEN_TRADE_QUEUE: 'OPEN_TRADE_QUEUE',
    PENDING_DEPOSITS: 'PENDING_DEPOSITS',
    FORFEIT_NOT_ACKNOWLEDGED: 'FORFEIT_NOT_ACKNOWLEDGED',
    FORFEIT_INCREASED: 'FORFEIT_INCREASED',
    DISPUTED_TRANSACTIONS: 'DISPUTED_TRANSACTIONS',
});

module.exports = {
    STATUS, OPEN_STATUSES, REASON_CODES, DEFAULT_GRACE_DAYS, MIN_GRACE_DAYS, MAX_GRACE_DAYS,
    STALE_PROCESSING_MS, RETRY_AFTER_MS, MAX_BATCH, BLOCKER, RULES, ALERT_AFTER_FAILURES, MAX_FAILURES,
};
