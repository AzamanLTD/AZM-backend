'use strict';

// =============================================================================
// How much money businesses confirmed as received outside Azaman, exactly.
//
// The figures are added up from rows, never estimated, and can be checked against
// them: `rows` says how many, and with `list` they come along.
//
//   confirmed    income lines a shop's confirmation wrote (outsidePayments/income)
//                that still stand, by the day they were confirmed. One the shop
//                took back does not count; `takenBack` says how much that was.
//                Invoices marked as paid before those lines existed count too, so
//                these figures and the admin's "invoices paid today" agree.
//   unconfirmed  proofs that wait for a shop. Said beside it, never added to it.
//   givenBack    money businesses sent back out of what they had confirmed, by the
//                day they sent it. Said beside `confirmed`, never taken off it.
//                What the customer says did not arrive does not count.
//   refundsOwed  money that has to go back and is not with the customer yet.
//   problems     payments the shop says did not come, or came short
//                (outsidePayments/problems lists them).
//
// Testing businesses and test payments are left out. Days are Ghana's, which are
// UTC days. Cedis only, as exact strings.
//
// `source` is OUTSIDE today. A payment provider and the wallet will be sources of
// their own beside it (phases 2 and 3), counted from their own rows.
// =============================================================================

const { Prisma } = require('@prisma/client');
const { OPEN_PROBLEMS } = require('./problems');

const SOURCE = 'OUTSIDE';
const DAY_MS = 24 * 60 * 60 * 1000;
const MOST_DAYS = 400;
const MOST_BUSINESSES = 200;
const SOURCE_TYPES = ['INVOICE_OUTSIDE', 'DINE_IN_OUTSIDE', 'DINE_IN_SHARE_OUTSIDE', 'ORDER_OUTSIDE', 'STAY_OUTSIDE', 'SEAT_OUTSIDE'];

const bad = (message) => Object.assign(new Error(message), { status: 400, code: 'INVALID_PERIOD' });
const dayOf = (value, name) => {
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? new Date(`${value}T00:00:00.000Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) throw bad(`${name} must be a day such as 2026-12-24.`);
    return day;
};

/** Both days included. Today when nothing is asked. */
function periodOf({ from, to }, now) {
    const today = new Date(now).toISOString().slice(0, 10);
    const first = dayOf(from ?? to ?? today, 'from');
    const last = dayOf(to ?? today, 'to');
    if (last < first) throw bad('The first day must not be after the last.');
    if ((last - first) / DAY_MS >= MOST_DAYS) throw bad(`Ask for at most ${MOST_DAYS} days.`);
    return { first, end: new Date(last.getTime() + DAY_MS), from: first.toISOString().slice(0, 10), to: last.toISOString().slice(0, 10) };
}

// Times are stored in UTC without a zone.
const at = (date) => Prisma.sql`${date.toISOString().replace('T', ' ').replace('Z', '')}::timestamp`;

/** One row for each payment that stands: what, whose, how much, when, how. */
const standing = ({ first, end }) => Prisma.sql`
    SELECT e.id,e."sourceType",e."sourceId" AS "billId",e."businessProfileId" AS business,e."amountGhs" AS amount,e."createdAt" AS at,
        COALESCE(e.metadata->>'paymentMethod','UNKNOWN') AS method,
        EXISTS (SELECT 1 FROM "BusinessLedgerEntry" r WHERE r."reversalOfId"=e.id) AS back
    FROM "BusinessLedgerEntry" e JOIN "BusinessProfile" b ON b.id=e."businessProfileId" AND NOT b."isTesting"
    WHERE e."sourceType" IN (${Prisma.join(SOURCE_TYPES)}) AND e."reversalOfId" IS NULL AND e.currency='GHS'
        AND COALESCE(e.metadata->>'test','false')<>'true' AND e."createdAt">=${at(first)} AND e."createdAt"<${at(end)}
    UNION ALL
    SELECT i.id,'INVOICE_OUTSIDE',i.id,i."businessProfileId",i."customerPaidGhs",i."paidAt",i."paymentMethod",false
    FROM "BusinessInvoice" i JOIN "BusinessProfile" b ON b.id=i."businessProfileId" AND NOT b."isTesting"
    WHERE i.status='PAID' AND i.currency='GHS' AND i."payTxHash" IS NULL AND i."paymentMethod" IN ('CASH','MOMO','BANK') AND i."customerPaidGhs" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "DineInTab" t WHERE t."invoiceId"=i.id)
        AND NOT EXISTS (SELECT 1 FROM "BusinessLedgerEntry" e WHERE e."sourceType"='INVOICE_OUTSIDE' AND e."sourceId"=i.id)
        AND i."paidAt">=${at(first)} AND i."paidAt"<${at(end)}`;

const KIND = Prisma.sql`CASE p."sourceType" WHEN 'INVOICE_OUTSIDE' THEN 'INVOICE' WHEN 'DINE_IN_OUTSIDE' THEN 'TABLE' WHEN 'DINE_IN_SHARE_OUTSIDE' THEN 'TABLE_SHARE'
    WHEN 'ORDER_OUTSIDE' THEN 'ORDER' WHEN 'STAY_OUTSIDE' THEN 'STAY' ELSE 'SEAT' END`;
const VERTICAL = Prisma.sql`CASE WHEN p."sourceType"='SEAT_OUTSIDE' THEN 'RIDE' WHEN b.category='FOOD_BEVERAGE' THEN 'EAT' WHEN b.category='HOSPITALITY' THEN 'STAY'
    WHEN b.category='FUEL' THEN 'FUEL' WHEN b.category='LOGISTICS' THEN 'RIDE' ELSE 'SHOP' END`;

async function confirmedTotals(prisma, { from, to, now = Date.now() } = {}) {
    const period = periodOf({ from, to }, now);
    // One picture of the data for every figure, so they always add up.
    return prisma.$transaction(async (tx) => {
        const by = (what) => tx.$queryRaw`WITH p AS (${standing(period)})
            SELECT ${what} AS name,COUNT(*)::int AS payments,SUM(p.amount)::numeric(20,2)::text AS "amountGhs"
            FROM p JOIN "BusinessProfile" b ON b.id=p.business WHERE NOT p.back GROUP BY 1`;
        const [total] = await tx.$queryRaw`WITH p AS (${standing(period)}) SELECT COUNT(*) FILTER (WHERE NOT back)::int AS payments,
                COALESCE(SUM(amount) FILTER (WHERE NOT back),0)::numeric(20,2)::text AS "amountGhs",
                COUNT(*) FILTER (WHERE back)::int AS "backPayments",COALESCE(SUM(amount) FILTER (WHERE back),0)::numeric(20,2)::text AS "backGhs" FROM p`;
        const days = await by(Prisma.sql`to_char(p.at,'YYYY-MM-DD')`);
        const kinds = await by(KIND);
        const verticals = await by(VERTICAL);
        const methods = await by(Prisma.sql`p.method`);
        const businesses = await tx.$queryRaw`WITH p AS (${standing(period)}) SELECT b.id,b."bizId",b."businessName" AS name,COUNT(*)::int AS payments,
                SUM(p.amount)::numeric(20,2)::text AS "amountGhs" FROM p JOIN "BusinessProfile" b ON b.id=p.business WHERE NOT p.back
                GROUP BY b.id ORDER BY SUM(p.amount) DESC,b.id LIMIT ${MOST_BUSINESSES}::int`;
        const [waiting] = await tx.$queryRaw`SELECT COUNT(*)::int AS payments,COALESCE(SUM(p.amount-p.received),0)::numeric(20,2)::text AS "amountGhs" FROM "OutsidePayment" p
                JOIN "BusinessProfile" b ON b.id=p.business AND NOT b."isTesting" WHERE p.status='WAITING' AND NOT p.test`;
        const [problems] = await tx.$queryRaw`SELECT COUNT(*)::int AS payments,COALESCE(SUM(p.amount-p.received),0)::numeric(20,2)::text AS "amountGhs" ${OPEN_PROBLEMS}`;
        const [back] = await tx.$queryRaw`SELECT COUNT(DISTINCT p.id)::int AS payments,COALESCE(SUM(r.amount),0)::numeric(20,2)::text AS "amountGhs" FROM "OutsidePaymentRefund" r
                JOIN "OutsidePayment" p ON p.id=r."paymentId" AND p.status='CONFIRMED' AND NOT p.test JOIN "BusinessProfile" b ON b.id=p.business AND NOT b."isTesting"
                WHERE r.state<>'MISSING' AND r."sentAt">=${period.first} AND r."sentAt"<${period.end}`;
        const [owed] = await tx.$queryRaw`SELECT COUNT(*)::int AS payments,COALESCE(SUM(p."refundAmount"
                -COALESCE((SELECT SUM(r.amount) FROM "OutsidePaymentRefund" r WHERE r."paymentId"=p.id AND r.state='RECEIVED'),0)),0)::numeric(20,2)::text AS "amountGhs" FROM "OutsidePayment" p
                JOIN "BusinessProfile" b ON b.id=p.business AND NOT b."isTesting" WHERE p."refundState" IN ('OWED','SENT') AND NOT p.test`;
        const sorted = (rows) => rows.sort((a, b) => Number(b.amountGhs) - Number(a.amountGhs) || a.name.localeCompare(b.name));
        const { backPayments, backGhs, ...confirmed } = total;
        return {
            source: SOURCE, currency: 'GHS', from: period.from, to: period.to,
            confirmed: { ...confirmed, takenBack: { payments: backPayments, amountGhs: backGhs } },
            byDay: days.sort((a, b) => a.name.localeCompare(b.name)).map(({ name, ...row }) => ({ day: name, ...row })),
            byVertical: sorted(verticals).map(({ name, ...row }) => ({ vertical: name, ...row })),
            byKind: sorted(kinds).map(({ name, ...row }) => ({ kind: name, ...row })),
            byMethod: sorted(methods).map(({ name, ...row }) => ({ method: name, ...row })),
            byBusiness: businesses,
            givenBack: back,
            // As they stand now, whatever the days asked for.
            unconfirmed: waiting, refundsOwed: owed, problems,
            generatedAt: new Date(now).toISOString(),
        };
    }, { isolationLevel: 'RepeatableRead', maxWait: 15000, timeout: 30000 });
}

/** The rows themselves, newest first, to check the totals against. */
async function confirmedRows(prisma, { from, to, page = 0, now = Date.now() } = {}) {
    const size = 100;
    const period = periodOf({ from, to }, now);
    const rows = await prisma.$queryRaw`WITH p AS (${standing(period)})
        SELECT p."billId",${KIND} AS kind,${VERTICAL} AS vertical,p.amount::numeric(20,2)::text AS "amountGhs",p.method,p.at,p.back AS "takenBack",b."bizId",b."businessName"
        FROM p JOIN "BusinessProfile" b ON b.id=p.business ORDER BY p.at DESC,p.id LIMIT ${size + 1}::int OFFSET ${page * size}::int`;
    return { source: SOURCE, from: period.from, to: period.to, rows: rows.slice(0, size), more: rows.length > size };
}

module.exports = { confirmedTotals, confirmedRows, SOURCE };
