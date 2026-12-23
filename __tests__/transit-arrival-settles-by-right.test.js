'use strict';

// =============================================================================
// Route-level proof for POST /api/business-os/transit/trips/:id/status on
// Arrived: the trip pays out at once only for someone who manages trips. A
// conductor (Manage boarding only) records the arrival; the trip settles at
// metadata.settleAfter (workers/transitSettlementWorker) unless a manager
// settles it sooner. The services are stubbed; their rules are proven in
// transit-trip-status.pg.test.js and transit-trip-settlement.pg.test.js.
// =============================================================================

jest.mock('../src/config/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, _res, next) => { if (!req.user) req.user = { id: 1 }; next(); },
    adminOnly: (_req, _res, next) => next(),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({
    protectActive: (_req, _res, next) => next(),
}));
// The caller's rights come from the test (x-test-rights), as requirePermission
// would resolve them.
jest.mock('../middleware/requirePermission', () => ({
    requirePermission: () => (req, _res, next) => {
        req.resolvedPermissions = String(req.headers['x-test-rights'] || '').split(',').filter(Boolean);
        req.businessProfileId = 'biz-1';
        next();
    },
    resolveBusinessContext: async () => ({ businessProfileId: 'biz-1' }),
}));

const SETTLE_AFTER = '2026-12-24T12:30:00.000Z';
jest.mock('../services/transitTripStatusService', () => ({
    applyTripStatus: jest.fn(async (_db, { tripId, body }) => ({
        replayed: false,
        event: body.status,
        notice: { event: body.status },
        trip: { id: tripId, status: body.status, metadata: { arrivedAt: '2026-12-24T11:30:00.000Z', settleAfter: '2026-12-24T12:30:00.000Z' } },
    })),
    tellPassengers: jest.fn(async () => ({ told: 3 })),
}));
jest.mock('../services/transitTripSettlement', () => ({
    settleTrip: jest.fn(async () => ({ settled: [{ outcome: 'RELEASED' }, { outcome: 'HELD' }], report: { money: { released: '450.00' } } })),
}));

const express = require('express');
const request = require('supertest');
const router = require('../routes/businessOSRoutes');
const { settleTrip } = require('../services/transitTripSettlement');

function app() {
    const a = express();
    a.set('prisma', {});
    a.use(express.json());
    a.use((req, _res, next) => { req.user = { id: 9 }; req.businessProfileId = 'biz-1'; next(); });
    a.use('/api/business-os', router);
    return a;
}

beforeEach(() => settleTrip.mockClear());

test('a conductor\u2019s Arrived pays nobody: it says when the trip settles', async () => {
    const res = await request(app()).post('/api/business-os/transit/trips/t1/status')
        .set('x-test-rights', 'transit.manifests.manage').send({ status: 'ARRIVED', eventId: 'ev-12345678' });
    expect(res.status).toBe(200);
    expect(settleTrip).not.toHaveBeenCalled();
    expect(res.body.settlement).toEqual({ scheduled: true, settleAfter: SETTLE_AFTER });
    expect(res.body.trip.settleAfter).toBe(SETTLE_AFTER);
});

test('someone who manages trips settles it at once (the owner too)', async () => {
    for (const rights of ['transit.trips.manage', '*']) {
        settleTrip.mockClear();
        // eslint-disable-next-line no-await-in-loop
        const res = await request(app()).post('/api/business-os/transit/trips/t1/status')
            .set('x-test-rights', rights).send({ status: 'ARRIVED', eventId: 'ev-12345678' });
        expect(res.status).toBe(200);
        expect(settleTrip).toHaveBeenCalledTimes(1);
        expect(res.body.settlement).toEqual({ settled: 2, failed: 0, money: { released: '450.00' } });
    }
});

test('other taps settle nothing', async () => {
    const res = await request(app()).post('/api/business-os/transit/trips/t1/status')
        .set('x-test-rights', 'transit.trips.manage').send({ status: 'DEPARTED' });
    expect(res.status).toBe(200);
    expect(settleTrip).not.toHaveBeenCalled();
    expect(res.body.settlement).toBeNull();
});
