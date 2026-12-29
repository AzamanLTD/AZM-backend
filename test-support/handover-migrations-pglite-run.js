'use strict';

// Execute the checked-in SQL on an empty in-memory engine. No connection
// string, installers, Prisma client or other infrastructure are involved.
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const migrations = [
    '20270103133000_floor_handovers',
    '20270103143000_duty_handovers',
];

async function exercise(db, table, scope, otherScope) {
    const insert = async (id, extra = {}) => {
        const row = {
            id, businessProfileId: 'shop', fromUserId: 1, toUserId: 2,
            fromShiftId: 'outgoing', toShiftId: 'incoming',
            expiresAt: '2099-01-01 00:15:00', ...scope, ...extra,
        };
        const columns = Object.keys(row).map(key => `"${key}"`).join(',');
        const params = Object.keys(row).map((_, i) => `$${i + 1}`).join(',');
        try {
            const result = await db.query(
                `INSERT INTO "${table}" (${columns}) VALUES (${params})
                 RETURNING "status", "createdAt" IS NOT NULL AS stamped, "decidedAt"`,
                Object.values(row),
            );
            return result.rows[0];
        } catch (error) {
            if (['23502', '23505', '23514'].includes(error.code)) return error.code;
            throw error;
        }
    };
    const now = '2099-01-01 00:00:00';
    const invalid = {
        missingBusiness: await insert('business', { businessProfileId: null }),
        missingShift: await insert('shift', { toShiftId: null }),
        self: await insert('self', { toUserId: 1 }),
        zeroWindow: await insert('zero', { createdAt: now, expiresAt: now }),
        reversed: await insert('negative', { createdAt: now, expiresAt: '2098-12-31 23:59:59' }),
        unknown: await insert('unknown', { status: 'DONE', decidedAt: now }),
        missingDecision: await insert('undated', { status: 'ACCEPTED' }),
        pendingWithDecision: await insert('dated', { decidedAt: now }),
    };

    if (table === 'DutyHandover') {
        invalid.kind = await insert('kind', { kind: 'TABLE' });
        invalid.version = await insert('version', { jobVersion: null });
        invalid.job = await insert('job', { jobId: null });
    } else {
        invalid.tab = await insert('tab', { tabId: null });
    }

    // PGlite schedules both requests on one connection. This checks the
    // unique index and conditional updates, not multi-session lock timing.
    const offers = await Promise.all([
        insert('a'), insert('b', { toUserId: 3, toShiftId: 'another' }),
    ]);
    const winner = offers[0] === '23505' ? 'b' : 'a';
    const independent = await insert('separate', otherScope);
    const decide = async status => (await db.query(
        `UPDATE "${table}" SET "status" = $1, "decidedAt" = CURRENT_TIMESTAMP
         WHERE "id" = $2 AND "status" = 'PENDING' RETURNING "id"`,
        [status, winner],
    )).rows.length;
    const decisions = await Promise.all([decide('ACCEPTED'), decide('DECLINED')]);
    const next = await insert('next');
    const past = {};
    for (const status of ['ACCEPTED', 'DECLINED', 'CANCELLED', 'SUPERSEDED', 'EXPIRED']) {
        past[status] = await insert(status, { status, decidedAt: now });
    }
    const counts = (await db.query(
        `SELECT COUNT(*) FILTER (WHERE "status" = 'PENDING')::int AS pending,
                COUNT(*) FILTER (WHERE "decidedAt" IS NOT NULL)::int AS closed
         FROM "${table}"`,
    )).rows[0];
    const otherBusiness = table === 'DutyHandover'
        ? await insert('otherBusiness', { businessProfileId: 'second' }) : null;
    const otherJob = table === 'DutyHandover'
        ? await insert('otherJob', { jobId: 'job-2' }) : null;
    return { otherBusiness, otherJob, invalid, offers, independent, decisions, next, past, counts };
}

async function run() {
    const db = new PGlite();
    try {
        for (const migration of migrations) {
            const source = path.join(__dirname, '../prisma/migrations', migration, 'migration.sql');
            await db.exec(fs.readFileSync(source, 'utf8'));
        }
        const floor = await exercise(db, 'FloorHandover', { tabId: 'tab' }, { tabId: 'other' });
        const duty = await exercise(db, 'DutyHandover', {
            kind: 'ROOM', jobId: 'job', jobVersion: '2027-01-03 14:00:00.111',
        }, { kind: 'STOCK' });
        console.log('RESULT ' + JSON.stringify({ floor, duty }));
    } finally {
        await db.close();
    }
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
