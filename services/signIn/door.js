'use strict';
// =============================================================================
// Which door somebody signed in through.
//
//   ADMIN      the admin portal's own sign-in
//   BUSINESS   the business portal's own sign-in
//   APP        everything else
//
// An administrator who signs in to the app is an ordinary person there: the
// account's power goes only with a sign-in made at a portal. The door is set
// by the portal's sign-in route on the request (never read from what a client
// sends), kept on the refresh token, and carried by each access token made
// from it. The accounts of everybody else carry no door.
//
// `throughDoor` is applied wherever an access token is read: protect
// (middleware/authMiddleware), adminBusinessScope and the live connections
// (src/sockets/socketAuth). A role read from the database instead of the token
// must ask `adminDoorClosed` as well.
// =============================================================================

const ADMIN = 'ADMIN';
const BUSINESS = 'BUSINESS';
const APP = 'APP';
const PORTALS = Object.freeze([ADMIN, BUSINESS]);

const isAdminRole = (role) => String(role || '').toUpperCase() === 'ADMIN';

/** What a refresh token keeps: the portal's name, or null for the app. */
const doorToKeep = (door) => (PORTALS.includes(door) ? door : null);

/** The claim an access token for `role` carries. Only an administrator's names a door. */
const doorClaim = (role, door) => (isAdminRole(role) ? { door: doorToKeep(door) ?? APP } : {});

/**
 * The person behind a verified access token, with no more power than the door
 * they came through gives. A token made before doors existed has no claim and
 * keeps its role; it ends by itself within minutes.
 */
function throughDoor(claims) {
    if (!claims || !isAdminRole(claims.role) || claims.door === undefined || PORTALS.includes(claims.door)) return claims;
    return { ...claims, role: 'USER', adminDoorClosed: true };
}

/** An administrator who is here as an ordinary person. */
const adminDoorClosed = (user) => user?.adminDoorClosed === true;

const CLOSED = Object.freeze({
    success: false,
    code: 'ADMIN_SIGN_IN_REQUIRED',
    message: 'This belongs to the admin portal. Sign in there.',
});

module.exports = { ADMIN, BUSINESS, APP, doorToKeep, doorClaim, throughDoor, adminDoorClosed, CLOSED };
