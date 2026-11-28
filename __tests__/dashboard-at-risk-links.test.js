// =============================================================================
// GET /api/business-os/dashboard/at-risk — where each alert sends the reader.
//
// Every alert carries a `link` to a page of the business portal. Four were
// addresses the portal does not have (/hotel/housekeeping, /restaurant/kitchen,
// /transit/fleet, /restaurant/inventory), and the portal sends an unknown
// address back to its home page. Shift swaps and time-off requests both went
// to /employees, which shows neither.
//
// Each alert now names the portal's own page for it (the portal's route list:
// src/App.jsx in AZM-businessPortal).
// Real router, real protect and requirePermission; Prisma is stubbed.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-at-risk-links';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const OWNER = 1;
const BIZ = { id: 'biz-A', userId: OWNER };

// The portal page for each kind of alert.
const PORTAL_PAGE = {
    HOUSEKEEPING_OVERDUE: '/hotel-housekeeping',
    KITCHEN_AGING: '/restaurant-kitchen',
    VEHICLE_MAINTENANCE: '/transit-fleet',
    SHIFT_SWAP_PENDING: '/scheduling',
    TIME_OFF_PENDING: '/time-off',
    NEGATIVE_REVIEW: '/reviews',
    RESERVATION_PENDING: '/reservations',
    LOW_STOCK: '/restaurant-inventory',
};

const hoursAgo = (h) => new Date(Date.now() - h * 3600e3);
const one = (row) => ({ findMany: jest.fn(async () => [row]) });

// One row behind every kind of alert.
function buildPrisma() {
    return {
        user: { findUnique: jest.fn(async ({ where }) => ({ id: where.id, tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => {
                if (where.userId !== undefined) return where.userId === OWNER ? BIZ : null;
                return where.id === BIZ.id ? BIZ : null;
            }),
            findUnique: jest.fn(async () => BIZ),
        },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        hotelHousekeepingTask: one({ id: 'hk-1', taskType: 'CLEAN', priority: 1, createdAt: hoursAgo(6), roomId: 'room-000012' }),
        kitchenOrder: one({ id: 'ko-1', ticketNumber: 14, tableNumber: 'T4', sentAt: hoursAgo(1) }),
        vehicleMaintenance: one({ id: 'vm-1', vehicleId: 'bus-1', type: 'SERVICE', description: 'Oil change', scheduledDate: hoursAgo(48) }),
        shiftSwap: one({ id: 'sw-1', reason: 'Family event', requestedAt: hoursAgo(5) }),
        timeOffRequest: one({ id: 'to-1', type: 'ANNUAL', startDate: hoursAgo(-72), isEmergency: false, reason: 'Travel' }),
        businessReview: one({ id: 'rv-1', rating: 1, comment: 'Cold food', createdAt: hoursAgo(20) }),
        reservation: one({ id: 'rs-1', reservationRef: 'RSV-1', partySize: 4, startDatetime: hoursAgo(-24), createdAt: hoursAgo(3) }),
        inventoryItem: { fields: { minimumStock: 'minimumStock' }, ...one({ id: 'in-1', name: 'Rice', currentStock: 0, minimumStock: 5, unit: 'kg' }) },
    };
}

const app = (prisma) => {
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return a;
};
const token = (id) => jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET);
const atRisk = (prisma) => request(app(prisma)).get('/api/business-os/dashboard/at-risk').set('Authorization', `Bearer ${token(OWNER)}`);

test('every kind of alert links to the portal page for it', async () => {
    const res = await atRisk(buildPrisma());
    expect(res.status).toBe(200);
    const linkByType = Object.fromEntries(res.body.items.map((i) => [i.type, i.link]));
    expect(linkByType).toEqual(PORTAL_PAGE);
});

test('no alert uses an address the portal does not have', async () => {
    const res = await atRisk(buildPrisma());
    const pages = new Set(Object.values(PORTAL_PAGE));
    expect(res.body.items).toHaveLength(Object.keys(PORTAL_PAGE).length);
    for (const item of res.body.items) {
        expect(pages.has(item.link)).toBe(true);
        // The portal's pages are one segment: /hotel-housekeeping, not /hotel/housekeeping.
        expect(item.link).toMatch(/^\/[a-z-]+$/);
    }
});

test('shift swaps and time-off requests go to their own pages, not the staff list', async () => {
    const res = await atRisk(buildPrisma());
    const link = (type) => res.body.items.find((i) => i.type === type).link;
    expect(link('SHIFT_SWAP_PENDING')).toBe('/scheduling');
    expect(link('TIME_OFF_PENDING')).toBe('/time-off');
    expect(res.body.items.some((i) => i.link === '/employees')).toBe(false);
});
