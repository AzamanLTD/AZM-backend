// services/dineInTableScanService.js
// =============================================================================
// Table QR dine-in.
//
// Each restaurant table can carry a QR code that encodes
// https://azaman.tech/t/<token>. The token is random (24 bytes, base64url, 32
// characters) and stored on the table (BusinessTable.scanToken). It is never
// derived from the table id, so knowing a table's id does not let anyone open
// a tab there, and staff can retire a printed code by rotating the token.
//
// A customer who scans the code joins the table
// (POST /api/dine-in/tables/:token/join): if they already have a tab at that
// table they get it back, otherwise a cedi (GHS) tab is opened for them there,
// marked openedVia 'TABLE_QR'. The business must have opted in
// (BusinessProfile.selfServiceDineIn) and must pass the same checks a staff
// member opening a tab passes (not suspended, KYB verified), and must not be
// paused by its owner.
//
// Concurrency: one active tab per table is a database rule
// (DineInTab_active_tab_per_table_key, every tab that is not over, see
// services/tableState.js: a paid table is free for the next guest at once). The join runs in
// one transaction that takes a per-customer-per-business advisory lock and
// then locks the table row, so a double tap (or two phones) serialize: the
// second request finds the first one's tab and returns it. If the insert still
// meets the unique index, the request re-reads and returns the winner's tab
// when it is the caller's.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { shareLink } = require('../src/config/shareLinks');
const { isOver, notOver, tableTaken } = require('./tableState');
const { isPresenceEnabled } = require('./presence/presenceFlag');
const { CONSENT_VERSION } = require('./presence/presenceService');

const SCAN_URL_BASE = shareLink('/t/');
const TOKEN_BYTES = 24;
// base64url of 24 bytes is exactly 32 characters from [A-Za-z0-9_-].
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const OPENED_VIA_TABLE_QR = 'TABLE_QR';
// The customer's own tab at the table is rejoined until it is over: OPEN,
// FINALIZED (waiting for them to pay), or a floor-plan state an older release
// wrote on the bill (SEATED, ORDERED, EATING, BILLING, CLEANING). Refusing
// those would lock the customer out of their own tab.
const isRejoinable = (tab, customerId) => !!tab && tab.customerId === customerId && !isOver(tab.status);

const fail = (httpStatus, code, message, extra = {}) =>
    Object.assign(new Error(message), { httpStatus, code, ...extra });

const newScanToken = () => crypto.randomBytes(TOKEN_BYTES).toString('base64url');
const isWellFormedToken = (token) => typeof token === 'string' && TOKEN_RE.test(token);
const scanUrlFor = (token) => `${SCAN_URL_BASE}${token}`;
const qrPayload = (table) => ({
    tableId: table.id,
    label: table.label,
    token: table.scanToken,
    url: scanUrlFor(table.scanToken),
});

// The table, if it belongs to this business (through its location).
const findBusinessTable = (prisma, businessProfileId, tableId) => prisma.businessTable.findFirst({
    where: { id: String(tableId || ''), location: { businessProfileId } },
    select: { id: true, label: true, scanToken: true, isActive: true, locationId: true },
});

// Write a fresh token. `onlyIfNull` makes a first issue race-safe: two staff
// reading the QR at once converge on one token instead of the second
// silently replacing the first one's printout. A token collision (unique
// index) is astronomically unlikely; it is retried with a new token.
const writeToken = async (prisma, tableId, { onlyIfNull }) => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            const result = await prisma.businessTable.updateMany({
                where: onlyIfNull ? { id: tableId, scanToken: null } : { id: tableId },
                data: { scanToken: newScanToken() },
            });
            return result.count;
        } catch (error) {
            if (error?.code !== 'P2002' || attempt === 2) throw error;
        }
    }
    return 0;
};

// GET /api/business-os/restaurant/tables/:id/qr — the table's QR payload,
// issuing the token on first read.
const getTableQr = async (prisma, { businessProfileId, tableId }) => {
    const table = await findBusinessTable(prisma, businessProfileId, tableId);
    if (!table) throw fail(404, 'TABLE_NOT_FOUND', 'Table not found.');
    if (table.scanToken) return qrPayload(table);
    await writeToken(prisma, table.id, { onlyIfNull: true });
    const issued = await findBusinessTable(prisma, businessProfileId, table.id);
    if (!issued?.scanToken) throw fail(500, 'QR_NOT_ISSUED', 'The table QR code could not be issued. Try again.');
    return qrPayload(issued);
};

// POST /api/business-os/restaurant/tables/:id/qr/rotate — a new token; the
// old printed code stops working at once. A tab already open at the table is
// not touched.
const rotateTableQr = async (prisma, { businessProfileId, tableId }) => {
    const table = await findBusinessTable(prisma, businessProfileId, tableId);
    if (!table) throw fail(404, 'TABLE_NOT_FOUND', 'Table not found.');
    await writeToken(prisma, table.id, { onlyIfNull: false });
    const rotated = await findBusinessTable(prisma, businessProfileId, table.id);
    return { ...qrPayload(rotated), previousTokenRetired: Boolean(table.scanToken) };
};

// The business-side checks, in the order a customer can act on them.
const assertTableJoinable = (table) => {
    const location = table.location;
    const business = location?.businessProfile;
    if (!business) throw fail(404, 'TABLE_NOT_FOUND', 'This table code is not recognised.');
    // Same refusals as the staff open-tab path (middleware/kybGateMiddleware).
    if (business.isSuspended) {
        throw fail(403, 'BUSINESS_SUSPENDED', 'This restaurant is not taking orders on Azaman right now.');
    }
    if (!business.selfServiceDineIn) {
        throw fail(403, 'SELF_SERVICE_OFF', 'This restaurant does not take orders from the table QR code. Please ask a waiter.');
    }
    if (!isClearedToTrade(business)) {
        throw fail(403, 'KYB_REQUIRED', 'This restaurant cannot take orders on Azaman yet. Please ask a waiter.');
    }
    if (business.isPausedByOwner) {
        throw fail(403, 'BUSINESS_PAUSED', 'This restaurant has paused orders on Azaman. Please ask a waiter.');
    }
    if (!location.isActive || !table.isActive) {
        throw fail(409, 'TABLE_UNAVAILABLE', 'This table is not taking orders right now. Please ask a waiter.');
    }
    return business;
};

const ACTIVE_TAB_SELECT = { id: true, customerId: true, status: true };
const sharedBills = require('./sharedBillService');
const { isClearedToTrade } = require('./testingBusiness');

const TABLE_SELECT = {
    id: true,
    label: true,
    isActive: true,
    locationId: true,
    location: {
        select: {
            id: true,
            isActive: true,
            businessProfileId: true,
            businessProfile: {
                select: {
                    id: true,
                    isSuspended: true,
                    isPausedByOwner: true,
                    kybStatus: true,
                    isTesting: true,
                    selfServiceDineIn: true,
                },
            },
        },
    },
};

const invalidVisit = () => fail(409, 'PRESENCE_REQUIRED', 'Scan for Azaman Presence at this branch again.');

// A visit confirms the branch only. Keep the visit, consent and beacon
// stable for the join, including any guest assignment in shared bills.
async function activeVisit(tx, customerId, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 36 ||
        !await isPresenceEnabled(tx)) throw invalidVisit();
    const [visit] = await tx.$queryRaw`
        SELECT s."businessProfileId", s."locationId"
        FROM "PresenceSession" s
        JOIN "PresenceBeacon" b ON b.id = s."beaconId"
            AND b."businessProfileId" = s."businessProfileId" AND b."locationId" = s."locationId"
            AND b."isActive" AND b."retiredAt" IS NULL
        JOIN "PresencePreference" p ON p."userId" = s."userId"
            AND p."nearbyDiscovery" AND p."consentVersion" >= ${CONSENT_VERSION}
        WHERE s.id = ${sessionId} AND s."userId" = ${customerId}
            AND s.role = 'CUSTOMER' AND s.method = 'BEACON' AND s.signal = 'BEACON'
            AND s."endedAt" IS NULL AND s."expiresAt" > clock_timestamp()
        FOR SHARE OF s, b, p`;
    if (!visit?.businessProfileId || !visit.locationId) throw invalidVisit();
    return visit;
}

// A typed table label is not a join credential. Only an existing open
// table assigned to this customer can be confirmed here.
const confirmTable = async (tx, { customerId, presenceSessionId, tableLabel }) => {
    if (!Number.isInteger(customerId) || customerId <= 0) {
        throw fail(401, 'CUSTOMER_REQUIRED', 'A signed-in customer is required.');
    }
    const label = typeof tableLabel === 'string' ? tableLabel.trim() : '';
    if (!label || label.length > 50) throw fail(400, 'TABLE_LABEL_REQUIRED', 'Enter the label on your table.');
    const { locationId, businessProfileId } = await activeVisit(tx, customerId, presenceSessionId);
    const labels = /^\d+$/.test(label) ? [label, `Table ${label}`] : [label];
    const rows = await tx.dineInTab.findMany({
        where: {
            customerId, locationId, businessProfileId, status: 'OPEN', reservationId: null,
            table: { locationId, label: { in: labels, mode: 'insensitive' }, location: { businessProfileId } },
        },
        select: { id: true, table: { select: TABLE_SELECT } },
        take: 2,
    });
    if (rows.length !== 1 || !rows[0].table) {
        throw fail(409, 'TABLE_NOT_CONFIRMED', 'Ask your waiter to confirm the table on your account.');
    }
    assertTableJoinable(rows[0].table);
    return { tabId: rows[0].id, tableId: rows[0].table.id, locationId, businessProfileId };
};

// POST /api/dine-in/tables/:token/join. Returns { tabId, created }.
const joinTable = async (prisma, { token, customerId, presenceSessionId }) => {
    if (!Number.isInteger(customerId) || customerId <= 0) {
        throw fail(401, 'CUSTOMER_REQUIRED', 'A signed-in customer is required.');
    }
    // A malformed token cannot name a table: answer as for an unknown one,
    // without a database read.
    if (!isWellFormedToken(token)) throw fail(404, 'TABLE_NOT_FOUND', 'This table code is not recognised.');

    const table = await prisma.businessTable.findUnique({
        where: { scanToken: token },
        select: TABLE_SELECT,
    });
    if (!table) throw fail(404, 'TABLE_NOT_FOUND', 'This table code is not recognised.');
    const business = assertTableJoinable(table);
    const businessProfileId = business.id;

    const inTransaction = () => prisma.$transaction(async (tx) => {
        // One join at a time per customer per business (a customer may not
        // hold two open tabs at one restaurant), then one at a time per table.
        await tx.$queryRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))::text AS locked',
            `dine-in-join:${businessProfileId}:${customerId}`,
        );
        await tx.$queryRawUnsafe('SELECT "id" FROM "BusinessTable" WHERE "id" = $1 FOR UPDATE', table.id);
        // Re-read the table under its lock: a staff member may have switched
        // it off between the first read and now.
        const current = await tx.businessTable.findUnique({
            where: { id: table.id },
            select: presenceSessionId === undefined ? { isActive: true } : { ...TABLE_SELECT, scanToken: true },
        });
        if (!current?.isActive) {
            throw fail(409, 'TABLE_UNAVAILABLE', 'This table is not taking orders right now. Please ask a waiter.');
        }
        if (presenceSessionId !== undefined) {
            const visit = await activeVisit(tx, customerId, presenceSessionId);
            if (current.scanToken !== token || current.locationId !== table.locationId ||
                assertTableJoinable(current).id !== businessProfileId ||
                visit.locationId !== current.locationId || visit.businessProfileId !== businessProfileId) {
                throw invalidVisit();
            }
        }

        const active = await tx.dineInTab.findFirst({
            where: { tableId: table.id, status: notOver() },
            select: ACTIVE_TAB_SELECT,
            orderBy: { openedAt: 'desc' },
        });
        if (active) {
            if (isRejoinable(active, customerId)) {
                return { tabId: active.id, created: false, role: 'HOST' };
            }
            // Shared bills: a friend at the same table joins the host's open
            // tab as a guest (when the admin switch is on). Off, or a tab that
            // cannot take guests (walk-in, bill already brought), keeps the
            // table occupied as before.
            const asGuest = await sharedBills.joinAsGuest(tx, { tab: active, customerId, businessProfileId });
            if (asGuest) return asGuest;
            throw fail(409, 'TABLE_OCCUPIED', 'Someone is already being served at this table. Please ask a waiter.');
        }

        // The staff path refuses a second open tab for a customer at one
        // business; so does this one, and it says where the open tab is.
        const elsewhere = await tx.dineInTab.findFirst({
            // Any tab of theirs that is not over, floor-plan states included.
            // A room bill (a hotel stay's tab) is not a table: a guest can
            // sit at the hotel's restaurant while their room bill is open.
            where: { businessProfileId, customerId, status: notOver(), reservationId: null },
            select: { id: true, tableId: true },
        });
        if (elsewhere) {
            throw fail(409, 'OPEN_TAB_ELSEWHERE', 'You already have an open tab at this restaurant.', { tabId: elsewhere.id });
        }

        const tab = await tx.dineInTab.create({
            data: {
                businessProfileId,
                customerId,
                locationId: table.locationId,
                tableId: table.id,
                status: 'OPEN',
                // Cedis, like every GHS tab: lines are priced from the
                // business's confirmed GHS prices, never converted.
                currency: 'GHS',
                openedVia: OPENED_VIA_TABLE_QR,
            },
            select: { id: true },
        });
        await tableTaken(tx, table.id);
        return { tabId: tab.id, created: true, role: 'HOST' };
    });

    try {
        const outcome = await inTransaction();
        return { ...outcome, businessProfileId, tableId: table.id, tableLabel: table.label, locationId: table.locationId };
    } catch (error) {
        if (error?.code !== 'P2002') throw error;
        // Lost a create race on the one-active-tab-per-table index: return the
        // winner's tab when it is the caller's, otherwise the table is taken.
        const winner = await prisma.dineInTab.findFirst({
            where: { tableId: table.id, status: notOver() },
            select: ACTIVE_TAB_SELECT,
            orderBy: { openedAt: 'desc' },
        });
        if (isRejoinable(winner, customerId)) {
            return { tabId: winner.id, created: false, role: 'HOST', businessProfileId, tableId: table.id, tableLabel: table.label, locationId: table.locationId };
        }
        throw fail(409, 'TABLE_OCCUPIED', 'Someone is already being served at this table. Please ask a waiter.');
    }
};

module.exports = {
    SCAN_URL_BASE,
    OPENED_VIA_TABLE_QR,
    newScanToken,
    isWellFormedToken,
    scanUrlFor,
    getTableQr,
    rotateTableQr,
    async verifyOrderVisit(tx, customerId, sessionId, tab) {
        const visit = await activeVisit(tx, customerId, sessionId);
        if (!tab.tableId || tab.locationId !== visit.locationId || tab.businessProfileId !== visit.businessProfileId) {
            throw invalidVisit();
        }
    },
    confirmTable,
    joinTable,
};
