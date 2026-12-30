'use strict';

// A private in-memory Postgres engine. The service executes its actual lock
// statements. A narrow Prisma adapter and a simulated ledger entry let us
// verify commit and rollback without connecting to any application database.
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { SCHEMA } = require('./storeRewardsPrismaStub');
const schema = require('node:fs').readFileSync(require.resolve('../prisma/schema.prisma'), 'utf8');
const stub = (name, exports) => { require.cache[require.resolve(name)] = { loaded: true, exports }; };
stub('../src/config/logger', { info() {}, warn() {}, error() {}, debug() {} });
stub('../services/bookingEscrowService', {
    REFUND_CLAIMABLE: ['FUNDED'], RELEASE_CLAIMABLE: ['FUNDED'],
    async _refundBookingEscrowTx(tx, { escrowId }) {
        const count = await tx.$executeRaw`UPDATE "SmartEscrow" SET status='REFUNDED'
            WHERE id=${escrowId} AND status='FUNDED'`;
        assert.equal(count, 1);
        return {};
    },
});
stub('../services/feeRefundPolicy', { REFUND_CAUSE: {}, refundsFeeNow: async () => true });
const { tripReport } = require('../services/transitTripSettlement');
const { cancelTripWithRefunds } = require('../services/transitTripCancellationService');
const scope = { tripId: 'trip', businessProfileId: 'owner' };

function client(db, locks, writes) {
    const rows = async (sql, args) => (await db.query(sql, args)).rows;
    const raw = async (parts, ...args) => {
        const sql = parts.reduce((text, part, i) => text + (i ? '$' + i : '') + part, '');
        const result = await db.query(sql, args);
        if (sql.startsWith('UPDATE')) writes.push(result.affectedRows);
        if (sql.includes('FOR UPDATE')) locks.push(result.rows.map(r => r.id));
        return result;
    };
    const update = async (sql, args) => {
        const count = (await db.query(sql, args)).affectedRows;
        writes.push(count);
        return { count };
    };
    const bookings = id => rows(`SELECT b.*,
        (SELECT json_agg(json_build_object('seatId', s."seatId")) FROM "TransitBookingSeat" s WHERE s."bookingId"=b.id) AS seats
        FROM "TransitBooking" b WHERE b."tripId"=$1`, [id]);
    return {
        $transaction: work => db.transaction(tx => work(client(tx, locks, writes))),
        $queryRaw: async (...args) => (await raw(...args)).rows,
        $executeRaw: async (...args) => (await raw(...args)).affectedRows,
        transitTrip: {
            findUnique: async ({ where }) => (await rows('SELECT * FROM "TransitTrip" WHERE id=$1', [where.id]))[0],
            findFirst: async ({ where }) => {
                const [trip] = await rows('SELECT * FROM "TransitTrip" WHERE id=$1 AND "businessProfileId"=$2',
                    [where.id, where.businessProfileId]);
                return trip && { ...trip, bookings: await bookings(where.id) };
            },
            updateMany: ({ where, data }) => update(
                'UPDATE "TransitTrip" SET status=$1 WHERE id=$2 AND "businessProfileId"=$3 AND status<>$4',
                [data.status, where.id, where.businessProfileId, where.status.not]),
        },
        transitBooking: {
            findMany: ({ where }) => where.status === 'CANCELLED' ? [] : bookings(where.tripId),
            updateMany: ({ where, data }) => update(
                'UPDATE "TransitBooking" SET status=$1 WHERE id=$2 AND status=ANY($3::text[])',
                [data.status, where.id, where.status.in]),
        },
        smartEscrow: {
            findMany: ({ where }) => rows('SELECT * FROM "SmartEscrow" WHERE id=ANY($1::text[])', [where.id.in]),
            findUnique: async ({ where }) => (await rows('SELECT * FROM "SmartEscrow" WHERE id=$1', [where.id]))[0],
        },
        outsidePayment: {
            findMany: ({ where }) => rows('SELECT * FROM "OutsidePayment" WHERE kind=$1 AND business=$2 AND "billId"=ANY($3::text[])',
                [where.kind, where.business, where.billId.in]),
        },
        driverAssignment: { findMany: async () => [] },
        cargoParcel: { findMany: async () => [] },
    };
}

async function run(db) {
    // Check the raw identifiers against the schema in this checkout.
    for (const [table, fields] of Object.entries({
        TransitTrip: ['id', 'businessProfileId'], TransitBooking: ['id', 'tripId', 'escrowId'],
        TransitBookingSeat: ['id', 'tripId'], SmartEscrow: ['id'], OutsidePayment: ['id', 'kind', 'billId'],
    })) {
        const model = schema.split('model ' + table + ' {')[1].split('\n}')[0];
        assert.doesNotMatch(model, /@@map\(/);
        for (const name of fields) {
            const field = SCHEMA[table].fields[name];
            assert.equal(field.type, 'String');
            assert.doesNotMatch(field.attrs, /@map\(/);
        }
    }
    await db.exec(`
        CREATE TABLE "TransitTrip" (id text PRIMARY KEY, "businessProfileId" text, status text,
            CONSTRAINT block_flip CHECK (status <> 'CANCELLED'));
        CREATE TABLE "SmartEscrow" (id text PRIMARY KEY, status text);
        CREATE TABLE "TransitBooking" (id text PRIMARY KEY, "tripId" text REFERENCES "TransitTrip",
            "escrowId" text REFERENCES "SmartEscrow", status text, "amountGhs" numeric, currency text);
        CREATE TABLE "TransitBookingSeat" (id text PRIMARY KEY, "tripId" text REFERENCES "TransitTrip",
            "bookingId" text REFERENCES "TransitBooking", "seatId" text);
        CREATE TABLE "OutsidePayment" (id text PRIMARY KEY, "billId" text, kind text, business text, received numeric);
        INSERT INTO "TransitTrip" VALUES ('trip','owner','SCHEDULED'),('other','second','SCHEDULED');
        INSERT INTO "SmartEscrow" VALUES ('escrow','FUNDED'),('other-money','FUNDED');
        INSERT INTO "TransitBooking" VALUES ('b','trip','escrow','CONFIRMED',25,'GHS'),('b2','other','other-money','CONFIRMED',25,'GHS');
        INSERT INTO "TransitBookingSeat" VALUES ('s','trip','b','A1'),('s2','other','b2','A1');
        INSERT INTO "OutsidePayment" VALUES ('p','b','SEAT','owner',0),('p2','b2','SEAT','second',0),
            ('unrelated','b','STAY','owner',0);
    `);
    const locks = [];
    const writes = [];
    const prisma = client(db, locks, writes);
    const review = async () => (await tripReport(prisma, scope)).cancellationReview;
    const cancel = (cancellationReview, businessProfileId = scope.businessProfileId) =>
        cancelTripWithRefunds(prisma, { ...scope, businessProfileId, cancellationReview });
    const state = async () => (await db.query(`SELECT t.status AS trip,b.status AS booking,e.status AS escrow
        FROM "TransitTrip" t JOIN "TransitBooking" b ON b."tripId"=t.id
        JOIN "SmartEscrow" e ON b."escrowId"=e.id ORDER BY b.id`)).rows;
    const original = await state();
    const first = await review();
    assert.deepEqual(await cancel(first, 'second'), { notFound: true });
    assert.deepEqual(locks.splice(0), [[]]);
    await db.exec(`UPDATE "OutsidePayment" SET received=1 WHERE id='p'`);
    assert.deepEqual(await cancel(first), { reviewChanged: true });
    assert.deepEqual(locks.splice(0), [['trip'], ['escrow'], ['b'], ['s'], ['p']]);
    assert.deepEqual(await state(), original);
    assert.deepEqual(writes, []);
    // Fail the final trip write after the booking and refund updates.
    const current = await review();
    await assert.rejects(cancel(current), { code: 'TRIP_CANCELLATION_UNCONFIRMED' });
    assert.deepEqual(await state(), original);
    assert.deepEqual(writes, [1, 1]);
    await db.exec('ALTER TABLE "TransitTrip" DROP CONSTRAINT block_flip');
    const success = await cancel(current);
    assert.equal(success.cancelled, true);
    assert.equal(success.summary.refunded, 1);
    assert.deepEqual(await state(), [{ trip: 'CANCELLED', booking: 'CANCELLED', escrow: 'REFUNDED' }, original[1]]);
    assert.deepEqual(await cancel(current), { reviewChanged: true });
    console.log('PASS reviewed trip locks, business scope, rollback, commit and replay');
}

(async () => {
    const db = new PGlite();
    try { await run(db); } finally { await db.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
