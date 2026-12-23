// services/marketplace/dineInSwitches.js
// =============================================================================
// The owner's dine-in switches on the public store reads.
//
//   selfServiceDineIn   — the app may offer "scan the table QR code" for this
//                         store (POST /api/dine-in/tables/:token/join).
//   acceptsReservations — the app may show Book for this store.
//
// Both are BusinessProfile columns, default false, set by the owner through
// PATCH /api/business/profile. Public reads publish them as plain booleans:
// a missing or non-true value reads as false, never as "unknown".
// =============================================================================
'use strict';

const withPublicDineInSwitches = (business) => {
    if (!business || typeof business !== 'object') return business;
    return {
        ...business,
        selfServiceDineIn: business.selfServiceDineIn === true,
        acceptsReservations: business.acceptsReservations === true,
    };
};

module.exports = { withPublicDineInSwitches };
