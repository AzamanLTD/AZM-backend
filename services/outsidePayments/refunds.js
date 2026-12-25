'use strict';

// Money that reached a business after the bill was gone, on its way back.
//
//   OWED      the shop said it arrived and that it cannot hand over the item
//   SENT      the shop sent it back, with its own reference
//   RECEIVED  the customer has it; closed
//
// Azaman moves none of it. The refund stays in front of both sides, and in the
// admin queue, until the customer says it arrived. The shop can write its
// reference again while it is on its way, and the customer can close it before
// the shop said "sent".

const { reject, seal, read } = require('../externalPaymentStore');
const record = require('./record');
const payments = require('./index');
const KINDS = require('./kinds');

const PAGE = 50;

const openRefund = (payment, version) => {
    if (payment?.status !== record.REFUND) reject(409, 'NO_REFUND', 'No money is owed back for this bill.');
    if (payment.refundState !== 'RECEIVED' && payment.version !== version) payments.stale();
};

async function sent(prisma, who, { kind, id, input, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await payments.open(tx, { kind, id });
        const { payer, reviewer } = await payments.sideOf(tx, who, found);
        if (payer) reject(403, 'OWN_PAYMENT', 'Only the business can say it sent the money.');
        const { payment, bill, business } = found;
        openRefund(payment, input.version);
        if (payment.refundState === 'RECEIVED') return { payment: await payments.shopView(tx, found, now), already: true };
        await tx.$executeRaw`UPDATE "OutsidePayment" SET "refundState"='SENT',"refundReference"=${input.reference ? seal(input.reference) : null},
            "refundSentAt"=clock_timestamp(),version=version+1,"updatedAt"=clock_timestamp() WHERE id=${payment.id}`;
        await record.log(tx, { actor: who.user, action: 'REFUND_SENT', business: business.id, outlet: payment.outlet, bill, amount: payment.refundAmount, employee: reviewer.employee });
        const next = { ...found, payment: await record.find(tx, kind, id) };
        return { payment: await payments.shopView(tx, next, now), told: { what: 'REFUND_SENT', ...next } };
    }, payments.TX);
}

async function received(prisma, who, { kind, id, input, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await payments.open(tx, { kind, id });
        const { payment, bill, business } = found;
        if (who.user !== bill.payer) payments.missing();
        openRefund(payment, input.version);
        if (payment.refundState === 'RECEIVED') return { payment: await payments.customerView(tx, found, now), already: true };
        await tx.$executeRaw`UPDATE "OutsidePayment" SET "refundState"='RECEIVED',"refundReceivedAt"=clock_timestamp(),
            version=version+1,"updatedAt"=clock_timestamp() WHERE id=${payment.id}`;
        await record.log(tx, { actor: who.user, action: 'REFUND_RECEIVED', business: business.id, outlet: payment.outlet, bill, amount: payment.refundAmount });
        const next = { ...found, payment: await record.find(tx, kind, id) };
        return { payment: await payments.customerView(tx, next, now), told: { what: 'REFUND_RECEIVED', ...next } };
    }, payments.TX);
}

/** For Azaman's operators: every refund still open, the oldest first. Tests are left out. */
async function openRefunds(prisma, { page = 0, now = Date.now() } = {}) {
    return prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`SELECT p.kind,p."billId",p."refundState" AS state,p."refundAmount"::text AS amount,p."refundReference" AS reference,
            p."refundOwedAt" AS "owedAt",p."refundSentAt" AS "sentAt",b.id AS "businessId",b."bizId",b."businessName",u.id AS "customerId",u.username
            FROM "OutsidePayment" p JOIN "BusinessProfile" b ON b.id=p.business JOIN "User" u ON u.id=p.payer
            WHERE p."refundState" IN ('OWED','SENT') AND NOT p.test ORDER BY p."refundOwedAt",p.id LIMIT ${PAGE + 1}::int OFFSET ${page * PAGE}::int`;
        const refunds = [];
        for (const { businessId, bizId, businessName, customerId, username, reference, ...row } of rows.slice(0, PAGE)) {
            const bill = await KINDS[row.kind].load(tx, row.billId, { lock: false });
            const open = now - new Date(row.owedAt).getTime();
            refunds.push({
                ...row, billReference: bill?.reference ?? null, reference: reference ? read(reference) : null,
                business: { id: businessId, bizId, name: businessName }, customer: { id: customerId, username },
                openForHours: Math.floor(open / 3600000), long: open >= payments.REFUND_LONG_AFTER,
            });
        }
        return { refunds, more: rows.length > PAGE };
    }, payments.TX);
}

module.exports = { sent, received, openRefunds };
