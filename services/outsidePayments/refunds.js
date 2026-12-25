'use strict';

// Money a business had, on its way back to the customer. Two reasons for it:
//
//   it reached the business after the bill was gone (status REFUND), or
//   the business confirmed it and gives it back, all or a part of it: the coach
//   trip was cancelled, an item was missing, too much was sent.
//
// Where it stands (OutsidePayment.refundState), for all that goes back:
//
//   OWED      some of it was not sent yet, or did not arrive
//   SENT      the shop says all of it is sent
//   RECEIVED  the customer has it; closed until more goes back
//
// Each sending is a row of its own (OutsidePaymentRefund) with how, when and the
// shop's own reference, and the customer answers it: RECEIVED or MISSING. A
// missing one counts as not sent, so the shop owes it again.
//
// Azaman moves none of it. A refund stays in front of both sides, and in the
// admin queue, until the customer says it arrived. The shop can put its last
// entry right while it is on its way, and the customer can close a refund before
// the shop said "sent". Money that was in the shop's income book leaves it with a
// line of its own (./income).

const { randomUUID } = require('node:crypto');
const record = require('./record');
const payments = require('./index');
const KINDS = require('./kinds');
const { bookRefund, unbookRefund } = require('./income');
const { SENT, RECEIVED, MISSING, OWED, counts, backOf, leftOf, mostOf } = require('./refundState');

const { PROBLEM, CONFIRMED, REFUND, pesewas, cedis, reject, seal, read } = record;
const PAGE = 50;

const day = (now) => new Date(now).toISOString().slice(0, 10);

/** The payment as it is after its refund rows changed. `total`: all that goes back. */
async function stand(tx, payment, { total, restart = false }) {
    const now = await record.find(tx, payment.kind, payment.billId);
    const left = total > backOf(now);
    const state = left ? OWED : now.refunds.some((row) => row.state === SENT) ? SENT : RECEIVED;
    const last = [...now.refunds].reverse().find(counts) ?? null;
    await tx.$executeRaw`UPDATE "OutsidePayment" SET status=${payment.status},"refundState"=${state},"refundAmount"=${cedis(total)}::numeric,"refundReference"=${last?.reference ?? null},
        "refundOwedAt"=CASE WHEN "refundOwedAt" IS NULL OR ${restart}::boolean THEN clock_timestamp() ELSE "refundOwedAt" END,
        "refundSentAt"=${last?.sentBy != null ? last.sentAt : null}::timestamptz,"refundReceivedAt"=CASE WHEN ${state}='RECEIVED' THEN clock_timestamp() ELSE NULL END,
        version=version+1,"updatedAt"=clock_timestamp() WHERE id=${payment.id}`;
    return record.find(tx, payment.kind, payment.billId);
}

/** One more sending, and its line in the shop's book when the money was in it. */
async function addRow(tx, { payment, bill, business }, { amount, method = null, sentOn = null, reference = null, state = SENT, by = null }) {
    const row = { id: randomUUID(), number: (payment.refunds.at(-1)?.number ?? 0) + 1, amount: cedis(amount), method };
    await tx.$executeRaw`INSERT INTO "OutsidePaymentRefund" (id,"paymentId",business,number,amount,method,"sentOn",reference,state,"sentBy","sentAt","answeredAt")
        VALUES (${row.id},${payment.id},${business.id},${row.number}::int,${row.amount}::numeric,${method},${sentOn}::date,${reference ? seal(reference) : null},${state},
        ${by}::int,clock_timestamp(),CASE WHEN ${state}='RECEIVED' THEN clock_timestamp() ELSE NULL END)`;
    await book(tx, { payment, bill, business }, row, backOf(payment));
    return row;
}

/** What came on top of the bill never was income, so it goes back first. */
async function book(tx, { payment, bill, business }, row, before) {
    if (payment.status !== CONFIRMED) return;
    const extra = record.cameIn(payment) - pesewas(payment.amount);
    const over = (sum) => (sum > extra ? sum - extra : 0n);
    const amount = over(before + pesewas(row.amount)) - over(before);
    if (amount > 0n) await bookRefund(tx, { business: business.id, bill, row, amount: cedis(amount), test: payment.test });
}

/** The payment, also one the shop recorded by hand without any proof. */
async function confirmedOr(tx, found) {
    if (found.payment || !found.bill.direct || !found.bill.amount) return found.payment;
    return record.byHand(tx, { bill: found.bill, business: found.business, outlet: found.bill.outlet });
}

const noRefund = () => reject(409, 'NO_REFUND', 'No money is owed back for this bill.');

/**
 * The shop sent money back. With `amount`: that much, of what is owed or of what
 * it confirmed. Without: all that is owed, or, when nothing is, its last entry
 * put right.
 */
async function sent(prisma, who, { kind, id, input, now = Date.now() }) {
    const { version, method = null, sentOn = null, reference = null } = input;
    if (sentOn && sentOn > day(now)) reject(400, 'DAY_IN_FUTURE', 'This day is still to come. Choose the day you sent the money.');
    return prisma.$transaction(async (tx) => {
        const found = await payments.open(tx, { kind, id });
        const { payer, reviewer } = await payments.sideOf(tx, who, found);
        if (payer) reject(403, 'OWN_PAYMENT', 'Only the business can say it sent the money.');
        const { bill, business } = found;
        if (!input.amount && found.payment?.refundState === RECEIVED) return { payment: await payments.shopView(tx, found, now), already: true };
        if ((found.payment?.version ?? 0) !== version) payments.stale();
        const payment = await confirmedOr(tx, found);
        if (![CONFIRMED, REFUND].includes(payment?.status)) noRefund();

        const owed = leftOf(payment);
        const amount = input.amount ? pesewas(input.amount) : owed;
        const last = payment.refunds.at(-1);
        const more = (values) => ({ actor: who.user, business: business.id, outlet: payment.outlet, bill, employee: reviewer.employee, ...values });
        let next;
        if (amount === 0n) {
            if (input.amount || last?.state !== SENT) {
                if (payment.status === REFUND && !input.amount) noRefund();
                reject(400, 'AMOUNT_NEEDED', 'Say how much you gave back.');
            }
            await tx.$executeRaw`UPDATE "OutsidePaymentRefund" SET reference=${reference ? seal(reference) : null},method=COALESCE(${method},method),
                "sentOn"=COALESCE(${sentOn}::date,"sentOn"),"sentBy"=${who.user}::int WHERE id=${last.id}`;
            next = await stand(tx, payment, { total: pesewas(payment.refundAmount) });
            await record.log(tx, more({ action: 'REFUND_SENT', amount: last.amount, reason: method ?? last.method }));
        } else {
            const most = mostOf(payment);
            if (amount > most) {
                reject(409, 'TOO_MUCH_BACK', most > 0n ? `You can give back at most GH₵ ${cedis(most)} of this payment.` : 'All of this payment was already given back.');
            }
            // What was agreed to go back, or more when the shop gives more.
            const before = payment.refundState ? pesewas(payment.refundAmount) : 0n;
            const total = amount > owed ? before + (amount - owed) : before;
            await addRow(tx, { payment, bill, business }, { amount, method, sentOn, reference, by: who.user });
            next = await stand(tx, payment, { total, restart: [null, RECEIVED].includes(payment.refundState) });
            await record.log(tx, more({ action: 'REFUND_SENT', amount: cedis(amount), reason: method }));
        }
        const after = { ...found, payment: next };
        return { payment: await payments.shopView(tx, after, now), told: { what: 'REFUND_SENT', ...after } };
    }, payments.TX);
}

/** What the customer may answer about, and only that side may. */
async function forPayer(tx, who, { kind, id, version }) {
    const found = await payments.open(tx, { kind, id });
    if (who.user !== found.bill.payer) payments.missing();
    if (!found.payment?.refundState) noRefund();
    if (found.payment.refundState !== RECEIVED && found.payment.version !== version) payments.stale();
    return found;
}

/** The customer has the money. What is on its way, else all that is owed. */
async function received(prisma, who, { kind, id, input, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await forPayer(tx, who, { kind, id, version: input.version });
        const { payment, bill, business } = found;
        if (payment.refundState === RECEIVED) return { payment: await payments.customerView(tx, found, now), already: true };
        const left = leftOf(payment);
        const onTheWay = payment.refunds.filter((row) => row.state === SENT);
        const lost = payment.refunds.at(-1)?.state === MISSING && pesewas(payment.refunds.at(-1).amount) <= left ? payment.refunds.at(-1) : null;
        let came;
        if (onTheWay.length) came = onTheWay.reduce((sum, row) => sum + pesewas(row.amount), 0n);
        else came = lost ? pesewas(lost.amount) : left;
        if (onTheWay.length || lost) {
            await tx.$executeRaw`UPDATE "OutsidePaymentRefund" SET state='RECEIVED',"answeredAt"=clock_timestamp()
                WHERE id=ANY(${(onTheWay.length ? onTheWay : [lost]).map((row) => row.id)}::text[])`;
            if (!onTheWay.length) await book(tx, { payment, bill, business }, lost, backOf(payment));
        } else {
            await addRow(tx, { payment, bill, business }, { amount: left, state: RECEIVED });
        }
        const next = { ...found, payment: await stand(tx, payment, { total: pesewas(payment.refundAmount) }) };
        await record.log(tx, { actor: who.user, action: 'REFUND_RECEIVED', business: business.id, outlet: payment.outlet, bill, amount: cedis(came) });
        return { payment: await payments.customerView(tx, next, now), told: { what: 'REFUND_RECEIVED', ...next } };
    }, payments.TX);
}

/** The shop says it was sent and it did not come. The shop owes it again, and both can ask Azaman. */
async function missing(prisma, who, { kind, id, input, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await forPayer(tx, who, { kind, id, version: input.version });
        const { payment, bill, business } = found;
        const onTheWay = payment.refunds.filter((row) => row.state === SENT);
        if (!onTheWay.length) reject(409, 'NOTHING_SENT', 'The business has not said that it sent this money.');
        await tx.$executeRaw`UPDATE "OutsidePaymentRefund" SET state='MISSING',"answeredAt"=clock_timestamp() WHERE id=ANY(${onTheWay.map((row) => row.id)}::text[])`;
        for (const row of onTheWay) await unbookRefund(tx, { business: business.id, row });
        const next = { ...found, payment: await stand(tx, payment, { total: pesewas(payment.refundAmount) }) };
        await record.log(tx, {
            actor: who.user, action: 'REFUND_MISSING', business: business.id, outlet: payment.outlet, bill,
            amount: cedis(onTheWay.reduce((sum, row) => sum + pesewas(row.amount), 0n)),
        });
        return { payment: await payments.customerView(tx, next, now), told: { what: 'REFUND_MISSING', ...next } };
    }, payments.TX);
}

/**
 * The business called off what was paid to it directly, so all of it goes back.
 * In the caller's transaction, which holds the bill. Null when it has nothing of
 * this customer's; otherwise what to announce after the commit.
 */
async function oweForCancelled(tx, { kind, id, actor }) {
    // Older unit adapters have no such table.
    if (typeof tx?.outsidePayment?.findUnique !== 'function') return null;
    const adapter = KINDS[kind];
    const bill = await adapter.load(tx, id, { lock: false });
    if (!bill) return null;
    const found = await payments.open(tx, { kind, id });
    let payment = await confirmedOr(tx, found);
    // It had only a part of the money. That goes back like money that came too late.
    if (payment?.status === PROBLEM && record.cameIn(payment) > 0n) payment = { ...payment, status: REFUND };
    // A proof that still waits is answered first: "it came, and goes back".
    if (![CONFIRMED, REFUND].includes(payment?.status)) return null;
    const total = record.cameIn(payment);
    if (payment.refundState && pesewas(payment.refundAmount) >= total) return null;
    const next = { ...found, payment: await stand(tx, payment, { total, restart: true }) };
    await record.log(tx, { actor, action: 'REFUND_OWED', business: found.business.id, outlet: payment.outlet, bill, amount: cedis(total - backOf(payment)), reason: 'CANCELLED_BY_BUSINESS' });
    return { what: 'CANCELLED_OWED', ...next, amount: cedis(total - backOf(payment)) };
}

/**
 * The shop agreed to give a part of what it confirmed back, or all of it: an item
 * was wrong, broken or missing. It then stands like any refund. In the caller's
 * transaction; returns what to announce after the commit.
 */
async function oweAgreed(tx, { kind, id, actor, amount }) {
    const found = await payments.open(tx, { kind, id });
    const payment = await confirmedOr(tx, found);
    if (payment?.status !== CONFIRMED) reject(409, 'NOTHING_PAID', 'You have not confirmed a payment for this, so there is no money to give back.');
    const most = mostOf(payment) - leftOf(payment);
    const more = pesewas(amount);
    if (more > most) reject(409, 'TOO_MUCH_BACK', most > 0n ? `You can give back at most GH₵ ${cedis(most)} of this payment.` : 'All of this payment is already given back or owed.');
    const before = payment.refundState ? pesewas(payment.refundAmount) : 0n;
    const next = { ...found, payment: await stand(tx, payment, { total: before + more, restart: [null, RECEIVED].includes(payment.refundState) }) };
    await record.log(tx, { actor, action: 'REFUND_OWED', business: found.business.id, outlet: payment.outlet, bill: found.bill, amount: cedis(more), reason: 'AGREED_WITH_CUSTOMER' });
    return { what: 'AGREED_OWED', ...next, amount: cedis(more) };
}

/** For Azaman's operators: every refund still open, the oldest first. Tests are left out. */
async function openRefunds(prisma, { page = 0, now = Date.now() } = {}) {
    return prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`SELECT p.kind,p."billId",p."refundState" AS state,
            (p."refundAmount"-COALESCE((SELECT SUM(r.amount) FROM "OutsidePaymentRefund" r WHERE r."paymentId"=p.id AND r.state='RECEIVED'),0))::text AS amount,
            p."refundReference" AS reference,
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

module.exports = { sent, received, missing, oweForCancelled, oweAgreed, openRefunds };
