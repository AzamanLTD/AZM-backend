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
});

module.exports = {
    STATUS, OPEN_STATUSES, REASON_CODES, DEFAULT_GRACE_DAYS, MIN_GRACE_DAYS, MAX_GRACE_DAYS,
    STALE_PROCESSING_MS, RETRY_AFTER_MS, MAX_BATCH, BLOCKER,
};
