'use strict';

// =============================================================================
// Payments a customer says they made and the business says did not come, or came
// short. Azaman holds none of this money: the list is there so that somebody can
// help both sides before the customer has to write.
//
// Testing businesses and test payments are left out.
// =============================================================================

const { Prisma } = require('@prisma/client');

const PAGE = 50;

const REAL = Prisma.sql`FROM "OutsidePayment" p JOIN "BusinessProfile" b ON b.id=p.business AND NOT b."isTesting" WHERE NOT p.test`;
/** The rows this file is about, for a count beside the other totals. */
const OPEN_PROBLEMS = Prisma.sql`${REAL} AND p.status='PROBLEM'`;

async function countProblems(prisma) {
    const [row] = await prisma.$queryRaw`SELECT COUNT(*)::int AS count,MIN(p."updatedAt") AS "oldestAt" ${OPEN_PROBLEMS}`;
    return row;
}

async function countRefunds(prisma) {
    const [row] = await prisma.$queryRaw`SELECT COUNT(*)::int AS count,MIN(p."refundOwedAt") AS "oldestAt" ${REAL} AND p."refundState" IN ('OWED','SENT')`;
    return row;
}

/** One page, the longest wait first, each with what the business answered. */
async function openProblems(prisma, { page = 0, now = Date.now() } = {}) {
    // Loaded here: they need this folder's index, which reads the totals' neighbours.
    const KINDS = require('./kinds');
    const record = require('./record');
    const { TX } = require('./index');
    return prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`SELECT p.kind,p."billId",p.amount::text AS "amountGhs",p.received::text AS "receivedGhs",p."updatedAt",
                b.id AS "businessId",b."bizId",b."businessName",u.id AS "customerId",u.username,
                a.number,a.method,a.reason,a.note,a."createdAt" AS "sentAt",a."reviewedAt",(a.proof='PICTURE') AS picture
            FROM "OutsidePayment" p JOIN "BusinessProfile" b ON b.id=p.business AND NOT b."isTesting" JOIN "User" u ON u.id=p.payer
            JOIN LATERAL (SELECT * FROM "OutsidePaymentAttempt" t WHERE t."paymentId"=p.id ORDER BY t.number DESC LIMIT 1) a ON TRUE
            WHERE NOT p.test AND p.status='PROBLEM' ORDER BY p."updatedAt",p.id LIMIT ${PAGE + 1}::int OFFSET ${page * PAGE}::int`;
        const problems = [];
        for (const row of rows.slice(0, PAGE)) {
            const bill = await KINDS[row.kind].load(tx, row.billId, { lock: false });
            const since = row.reviewedAt ?? row.updatedAt;
            problems.push({
                kind: row.kind, billId: row.billId, reference: bill?.reference ?? null,
                // Paid another way or cancelled since: nothing is left to settle.
                settled: Boolean(!bill || bill.paid || bill.closed),
                amountGhs: row.amountGhs, receivedGhs: row.receivedGhs, method: row.method,
                proofs: row.number, proofHasPicture: row.picture, sentAt: row.sentAt,
                answer: { reason: row.reason, note: row.note ? record.read(row.note) : null, at: since },
                openForHours: Math.max(0, Math.floor((now - new Date(since).getTime()) / 3600000)),
                business: { id: row.businessId, bizId: row.bizId, name: row.businessName },
                customer: { id: row.customerId, username: row.username },
            });
        }
        return { problems, more: rows.length > PAGE };
    }, TX);
}

module.exports = { OPEN_PROBLEMS, countProblems, countRefunds, openProblems };
