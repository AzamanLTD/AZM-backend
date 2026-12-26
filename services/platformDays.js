'use strict';

// =============================================================================
// The platform day by day, for the first page of the admin portal: people who
// joined, businesses that joined, and what was ordered in each vertical.
//
// Counted from the rows each time, never estimated. Testing businesses and what
// was ordered from them are left out, and so is what was called off. Money is not
// here: services/outsidePayments/totals adds that up, by day too.
//
// Days are Ghana's, which are UTC days. Every day of the period is in the
// answer, so a day without anything is a true 0.
// =============================================================================

const { Prisma } = require('@prisma/client');

const DAY_MS = 24 * 60 * 60 * 1000;
const USUAL_DAYS = 14;
const MOST_DAYS = 90;
const VERTICALS = Object.freeze(['EAT', 'SHOP', 'STAY', 'RIDE', 'FUEL']);

const bad = (message) => Object.assign(new Error(message), { status: 400, code: 'INVALID_PERIOD' });

function periodOf(days, now) {
    const asked = days === undefined || days === '' ? USUAL_DAYS : Number(days);
    if (!Number.isInteger(asked) || asked < 1 || asked > MOST_DAYS) throw bad(`Ask for 1 to ${MOST_DAYS} days.`);
    const today = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`);
    const names = Array.from({ length: asked }, (_, i) => new Date(today - (asked - 1 - i) * DAY_MS).toISOString().slice(0, 10));
    return { names, first: new Date(today - (asked - 1) * DAY_MS), before: new Date(today - (2 * asked - 1) * DAY_MS) };
}

// Times are stored in UTC without a zone.
const at = (date) => Prisma.sql`${date.toISOString().replace('T', ' ').replace('Z', '')}::timestamp`;
const day = (column) => Prisma.sql`to_char(${column},'YYYY-MM-DD')`;

/** Everything asked for since a moment: which vertical, and when. */
const asked = (since) => Prisma.sql`
    SELECT CASE b.category::text WHEN 'FOOD_BEVERAGE' THEN 'EAT' WHEN 'HOSPITALITY' THEN 'STAY' WHEN 'FUEL' THEN 'FUEL' WHEN 'LOGISTICS' THEN 'RIDE' ELSE 'SHOP' END AS vertical,o."createdAt" AS at
    FROM "BusinessOrder" o JOIN "BusinessProfile" b ON b.id=o."businessProfileId" AND NOT b."isTesting" WHERE o."createdAt">=${at(since)} AND o.status::text NOT LIKE '%CANCELLED%'
    UNION ALL
    SELECT 'EAT',t."openedAt" FROM "DineInTab" t JOIN "BusinessProfile" b ON b.id=t."businessProfileId" AND NOT b."isTesting" WHERE t."openedAt">=${at(since)} AND t.status NOT LIKE '%CANCELLED%'
    UNION ALL
    SELECT 'EAT',t."createdAt" FROM "TableBooking" t JOIN "BusinessProfile" b ON b.id=t."businessProfileId" AND NOT b."isTesting" WHERE t."createdAt">=${at(since)} AND t.status NOT LIKE '%CANCELLED%'
    UNION ALL
    SELECT 'STAY',r."createdAt" FROM "Reservation" r JOIN "BusinessProfile" b ON b.id=r."businessProfileId" AND NOT b."isTesting" WHERE r."createdAt">=${at(since)} AND r.status::text NOT LIKE '%CANCELLED%'
    UNION ALL
    SELECT 'RIDE',t."createdAt" FROM "TransitBooking" t JOIN "BusinessProfile" b ON b.id=t."businessProfileId" AND NOT b."isTesting" WHERE t."createdAt">=${at(since)} AND t.status::text NOT LIKE '%CANCELLED%'`;

/**
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ days?: string|number, now?: number }} [ask]
 */
async function platformDays(prisma, { days, now = Date.now() } = {}) {
    const { names, first, before } = periodOf(days, now);
    const dayAgo = new Date(now - DAY_MS);
    const weekAgo = new Date(now - 7 * DAY_MS);
    return prisma.$transaction(async (tx) => {
        const [people] = await tx.$queryRaw`SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE "lastSeenAt">=${at(dayAgo)})::int AS "seenToday",
            COUNT(*) FILTER (WHERE "lastSeenAt">=${at(weekAgo)})::int AS "seenThisWeek",
            COUNT(*) FILTER (WHERE "createdAt">=${at(before)} AND "createdAt"<${at(first)})::int AS "joinedBefore" FROM "User" WHERE NOT "isDeleted"`;
        const joined = await tx.$queryRaw`SELECT ${day(Prisma.sql`"createdAt"`)} AS day,COUNT(*)::int AS n FROM "User" WHERE NOT "isDeleted" AND "createdAt">=${at(first)} GROUP BY 1`;
        const [businesses] = await tx.$queryRaw`SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE "kybStatus"::text='VERIFIED')::int AS verified,
            COUNT(*) FILTER (WHERE "createdAt">=${at(before)} AND "createdAt"<${at(first)})::int AS "joinedBefore" FROM "BusinessProfile" WHERE NOT "isTesting"`;
        const opened = await tx.$queryRaw`SELECT ${day(Prisma.sql`"createdAt"`)} AS day,COUNT(*)::int AS n FROM "BusinessProfile" WHERE NOT "isTesting" AND "createdAt">=${at(first)} GROUP BY 1`;
        const orders = await tx.$queryRaw`WITH o AS (${asked(before)}) SELECT ${day(Prisma.sql`o.at`)} AS day,o.vertical,COUNT(*)::int AS n FROM o GROUP BY 1,2`;

        const line = (rows) => { const by = new Map(rows.map((r) => [r.day, r.n])); return names.map((name) => by.get(name) || 0); };
        const sum = (list) => list.reduce((a, b) => a + b, 0);
        const inPeriod = orders.filter((r) => names.includes(r.day));
        const byDay = names.map((name) => sum(inPeriod.filter((r) => r.day === name).map((r) => r.n)));
        const joinedLine = line(joined);
        const openedLine = line(opened);
        return {
            days: names,
            people: { total: people.total, seenToday: people.seenToday, seenThisWeek: people.seenThisWeek, joined: joinedLine, joinedTotal: sum(joinedLine), joinedBefore: people.joinedBefore },
            businesses: { total: businesses.total, verified: businesses.verified, joined: openedLine, joinedTotal: sum(openedLine), joinedBefore: businesses.joinedBefore },
            orders: {
                byDay, total: sum(byDay), before: sum(orders.filter((r) => !names.includes(r.day)).map((r) => r.n)),
                byVertical: VERTICALS.map((vertical) => {
                    const own = line(inPeriod.filter((r) => r.vertical === vertical));
                    return { vertical, byDay: own, total: sum(own) };
                }),
            },
            generatedAt: new Date(now).toISOString(),
        };
    }, { isolationLevel: 'RepeatableRead', maxWait: 15000, timeout: 30000 });
}

module.exports = { platformDays, periodOf, MOST_DAYS };
