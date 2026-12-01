// services/dineInWalkIn.js
// =============================================================================
// Walk-in dine-in tabs.
//
// A walk-in is a guest without the Azaman app. Their tab has no customer
// (DineInTab.customerId NULL) and a guestLabel instead: what staff call them,
// a name or the table label. With no customer there is nobody whose reviews,
// tab list or order history the tab could reach, and nobody who can pay it
// from a wallet: it is a cedi tab, closed in cash at the till
// (DineInCashCloseService).
// =============================================================================
'use strict';

const GUEST_LABEL_MAX = 100;

// The business portal has sent this placeholder AZM-ID for walk-ins. Real
// AZM-IDs are "AZM-" plus nine digits, so it can never name an account; it is
// read as a walk-in instead of being looked up.
const LEGACY_WALK_IN_AZAMAN_ID = 'guest-walkin';

const walkInFail = (code, message) => Object.assign(new Error(message), { code });

// Trimmed, inner whitespace collapsed, at most GUEST_LABEL_MAX characters;
// null when nothing is left.
const normalizeGuestLabel = (value) => {
    if (value == null) return null;
    if (typeof value !== 'string') throw walkInFail('INVALID_GUEST_LABEL', 'guestLabel must be text.');
    const label = value.replace(/\s+/g, ' ').trim();
    if (!label) return null;
    if (label.length > GUEST_LABEL_MAX) {
        throw walkInFail('INVALID_GUEST_LABEL', `guestLabel must be at most ${GUEST_LABEL_MAX} characters.`);
    }
    return label;
};

const isWalkInTab = (tab) => tab != null && tab.customerId == null;

const walkInCashOnly = () => walkInFail('WALK_IN_CASH_ONLY',
    'This is a walk-in tab. It is settled in cash at the till, not billed to an Azaman account.');

// Who added a line: the staff member, or (customer-side) the customer. A
// walk-in tab has no customer to fall back on.
const lineAuthor = (addedBy, tab) => {
    const actor = addedBy || tab.customerId;
    if (actor == null) throw walkInFail('INVALID_INPUT', 'The staff member adding the item is required.');
    return actor;
};

// Customer-scoped reads filter on customerId. Prisma reads `customerId:
// undefined` as no filter and `customerId: null` as IS NULL, so a missing id
// would return every tab, or every walk-in tab. Refuse instead.
const assertCustomerId = (customerId) => {
    if (!Number.isInteger(customerId) || customerId <= 0) {
        throw Object.assign(new Error('A signed-in customer is required.'), { httpStatus: 401, code: 'CUSTOMER_REQUIRED' });
    }
};

module.exports = {
    GUEST_LABEL_MAX,
    LEGACY_WALK_IN_AZAMAN_ID,
    walkInFail,
    normalizeGuestLabel,
    isWalkInTab,
    walkInCashOnly,
    lineAuthor,
    assertCustomerId,
};
