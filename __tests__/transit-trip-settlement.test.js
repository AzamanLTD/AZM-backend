'use strict';

/**
 * RIDE SETTLEMENT TIMINGS, without a database:
 *   • the two timings read and save as whole minutes, audited, within limits;
 *   • the status service reads them with their defaults (10 and 60).
 * The arrival rules and the sweep against PostgreSQL are
 * __tests__/transit-trip-status.pg.test.js (T8) and
 * __tests__/transit-trip-settlement.pg.test.js (P5 to P7).
 */

const resOf = () => ({
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
});

describe('the ride timings in admin settings', () => {
    const ctrl = require('../controllers/adminSettingsController');
    const prismaWith = (settings) => {
        const writes = [];
        const prisma = {
            globalSettings: {
                findUnique: async () => settings,
                create: async () => settings,
                update: async (args) => { writes.push(args.data); return { ...settings, ...args.data }; },
            },
            adminSettingsAuditLog: { create: async (args) => { writes.push({ audit: args.data }); return args.data; } },
            $transaction: async (ops) => Promise.all(ops),
        };
        return { prisma, writes };
    };
    const req = (prisma, body = {}) => ({ app: { get: () => prisma }, user: { id: 7, username: 'admin' }, body });

    test('GET reports both as stored', async () => {
        const { prisma } = prismaWith({ id: 1, rideArrivalMinMinutes: 10, rideSettleDelayMinutes: 60, smartEscrowFeePct: 0.02 });
        const res = resOf();
        await ctrl.getSettings(req(prisma), res);
        expect(res.body.settings).toMatchObject({ rideArrivalMinMinutes: 10, rideSettleDelayMinutes: 60 });
    });

    test('PUT saves whole minutes within limits only, with an audit row', async () => {
        for (const body of [
            { rideArrivalMinMinutes: '15' }, { rideArrivalMinMinutes: 2.5 }, { rideArrivalMinMinutes: -1 },
            { rideArrivalMinMinutes: 241 }, { rideSettleDelayMinutes: 1441 }, { rideSettleDelayMinutes: null },
        ]) {
            const { prisma, writes } = prismaWith({ id: 1, rideArrivalMinMinutes: 10, rideSettleDelayMinutes: 60 });
            const bad = resOf();
            // eslint-disable-next-line no-await-in-loop
            await ctrl.updateSettings(req(prisma, body), bad);
            expect({ body, status: bad.statusCode }).toEqual({ body, status: 400 });
            expect(writes).toHaveLength(0);
        }
        const { prisma, writes } = prismaWith({ id: 1, rideArrivalMinMinutes: 10, rideSettleDelayMinutes: 60 });
        const ok = resOf();
        await ctrl.updateSettings(req(prisma, { rideArrivalMinMinutes: 0, rideSettleDelayMinutes: 120 }), ok);
        expect(ok.statusCode).toBe(200);
        expect(writes[0]).toEqual({ rideArrivalMinMinutes: 0, rideSettleDelayMinutes: 120 });
        expect(writes[1].audit.changes).toEqual({
            rideArrivalMinMinutes: { old: 10, new: 0 },
            rideSettleDelayMinutes: { old: 60, new: 120 },
        });
    });
});

describe('the status service reads the timings', () => {
    const { rideTimings, ARRIVAL_MIN_MINUTES_DEFAULT, SETTLE_DELAY_MINUTES_DEFAULT } = require('../services/transitTripStatusService');
    const db = (row) => ({ globalSettings: { findUnique: async () => row } });

    test('as set, and the defaults when the row says nothing', async () => {
        expect([ARRIVAL_MIN_MINUTES_DEFAULT, SETTLE_DELAY_MINUTES_DEFAULT]).toEqual([10, 60]);
        expect(await rideTimings(db({ rideArrivalMinMinutes: 0, rideSettleDelayMinutes: 15 }))).toEqual({ arrivalMinMinutes: 0, settleDelayMinutes: 15 });
        expect(await rideTimings(db(null))).toEqual({ arrivalMinMinutes: 10, settleDelayMinutes: 60 });
        expect(await rideTimings(db({ rideArrivalMinMinutes: null }))).toEqual({ arrivalMinMinutes: 10, settleDelayMinutes: 60 });
    });
});
