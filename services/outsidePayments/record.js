'use strict';

// =============================================================================
// The stored side of paying a business outside Azaman.
//
//   OutsidePayment          one per bill (kind + billId): what is owed, what
//                           the shop says it received, and where it stands.
//   OutsidePaymentAttempt   one per proof the customer sent. Never overwritten.
//   OutsidePaymentPicture   its pictures, in order, each with the SHA-256 of the
//                           file as it arrived.
//   OutsidePaymentRefund    one each time the shop sent money back (./refunds).
//
// Every writer locks the bill's own row first and this record second, so two
// people deciding at once take turns. `version` goes up with every change.
//
// What a proof says and what the shop wrote back are sealed. A transaction ID
// is also kept as a keyed hash, which is how the same ID is found on another
// bill of the same business without keeping it readable.
// =============================================================================

const { createHmac, randomUUID } = require('node:crypto');
const { seal, read, reject } = require('../externalPaymentStore');
const { parseAmountToPesewas, pesewasToAmountString } = require('../paymentRequestService');

const WAITING = 'WAITING';
const PROBLEM = 'PROBLEM';
const CONFIRMED = 'CONFIRMED';
/** The money came after the bill was gone, and goes back (./refunds). */
const REFUND = 'REFUND';

const pesewas = (amount) => (/^0+(\.0+)?$/.test(String(amount)) ? 0n : parseAmountToPesewas(String(amount)));
const cedis = (value) => (value > 0n ? pesewasToAmountString(value) : '0.00');

/** What one attempt put towards the bill, as the shop said. */
function countsFor(attempt) {
    if (attempt.status === CONFIRMED) return pesewas(attempt.received);
    if (attempt.status !== PROBLEM) return 0n;
    if (attempt.reason === 'LESS') return pesewas(attempt.received);
    // More than was owed covers it; the rest is between the two of them.
    return attempt.reason === 'MORE' ? pesewas(attempt.due) : 0n;
}
const total = (attempts) => attempts.reduce((sum, attempt) => sum + countsFor(attempt), 0n);

/** The bill's record with its attempts, oldest first, or null. `lock` holds it to the end of the transaction. */
async function find(db, kind, billId, { lock = false } = {}) {
    const [payment] = lock
        ? await db.$queryRaw`SELECT id,kind,"billId",business,outlet,owner,payer,amount::text,received::text,status,version,test,"createdAt","updatedAt","confirmedAt",
            "refundState","refundAmount"::text,"refundReference","refundOwedAt","refundSentAt","refundReceivedAt"
            FROM "OutsidePayment" WHERE kind=${kind} AND "billId"=${billId} FOR UPDATE`
        : await db.$queryRaw`SELECT id,kind,"billId",business,outlet,owner,payer,amount::text,received::text,status,version,test,"createdAt","updatedAt","confirmedAt",
            "refundState","refundAmount"::text,"refundReference","refundOwedAt","refundSentAt","refundReceivedAt"
            FROM "OutsidePayment" WHERE kind=${kind} AND "billId"=${billId}`;
    if (!payment) return null;
    const attempts = await db.$queryRaw`SELECT id,number,proof,due::text,details,"transactionHash",revision,method,"paidToOldDetails",status,
        received::text,reason,note,"reviewedBy","reviewedAt",nudges,"nudgedAt","createdAt"
        FROM "OutsidePaymentAttempt" WHERE "paymentId"=${payment.id} ORDER BY number`;
    const pictures = await db.$queryRaw`SELECT "attemptId",number,sha256,image IS NOT NULL AS kept FROM "OutsidePaymentPicture"
        WHERE "paymentId"=${payment.id} ORDER BY number`;
    const refunds = await db.$queryRaw`SELECT id,number,amount::text,method,to_char("sentOn",'YYYY-MM-DD') AS "sentOn",reference,state,"sentBy","sentAt","answeredAt"
        FROM "OutsidePaymentRefund" WHERE "paymentId"=${payment.id} ORDER BY number`;
    return { ...payment, refunds, attempts: attempts.map((attempt) => ({ ...attempt, pictures: pictures.filter((p) => p.attemptId === attempt.id) })) };
}

/** Everything the shop said arrived for this bill, more than the bill too. */
function cameIn(payment) {
    if (!payment.attempts.length) return pesewas(payment.received);
    return payment.attempts.reduce((sum, a) => sum + (a.received && (a.status === CONFIRMED || ['LESS', 'MORE'].includes(a.reason)) ? pesewas(a.received) : 0n), 0n);
}

const latestOf = (payment) => (payment && payment.attempts.length ? payment.attempts[payment.attempts.length - 1] : null);

/** What is still owed. */
const dueOn = (amount, payment) => {
    const left = pesewas(amount) - (payment ? total(payment.attempts) : 0n);
    return cedis(left > 0n ? left : 0n);
};

/** What the latest attempt has to bring for the bill to be paid. */
const expectedOf = (amount, payment) => dueOn(amount, { attempts: payment.attempts.slice(0, -1) });

/** Letters and digits as printed: case, dots and spaces do not count, zeros in front do. */
const plainId = (id) => String(id).toUpperCase().replace(/[.\s]/g, '');
function hashOf(business, transactionId) {
    if (!transactionId) return null;
    const key = createHmac('sha256', String(process.env.ENCRYPTION_KEY)).update('outside-payment-transaction-id').digest();
    return createHmac('sha256', key).update(`${business}|${plainId(transactionId)}`).digest('hex');
}

async function addAttempt(tx, { payment, bill, business, outlet, proof, details, pictures = [], due, revision, method, paidToOldDetails = false, test = false }) {
    let id = payment?.id;
    if (!payment) {
        id = randomUUID();
        await tx.$executeRaw`INSERT INTO "OutsidePayment" (id,kind,"billId",business,outlet,owner,payer,amount,status,version,test)
            VALUES (${id},${bill.kind},${bill.id},${business.id},${outlet},${business.userId}::int,${bill.payer}::int,${bill.amount}::numeric,
            ${WAITING},1,${test}::boolean)`;
    } else {
        await tx.$executeRaw`UPDATE "OutsidePayment" SET amount=${bill.amount}::numeric,status=${WAITING},version=version+1,
            "updatedAt"=clock_timestamp() WHERE id=${id}`;
    }
    const number = (latestOf(payment)?.number ?? 0) + 1;
    const attemptId = randomUUID();
    await tx.$executeRaw`INSERT INTO "OutsidePaymentAttempt"
        (id,"paymentId",business,number,proof,due,details,"transactionHash",revision,method,"paidToOldDetails","createdAt")
        VALUES (${attemptId},${id},${business.id},${number}::int,${proof},${due}::numeric,${seal(details)},
        ${hashOf(business.id, details.transactionId)},${revision},${method},${paidToOldDetails}::boolean,clock_timestamp())`;
    for (const [i, { image, sha256 = null }] of pictures.entries()) {
        await tx.$executeRaw`INSERT INTO "OutsidePaymentPicture" (id,"paymentId","attemptId",business,number,image,sha256)
            VALUES (${randomUUID()},${id},${attemptId},${business.id},${i + 1}::int,${image},${sha256})`;
    }
    return find(tx, bill.kind, bill.id);
}

/**
 * The shop has this money and no proof was sent: it recorded the payment by
 * hand. `direct` is what the bill says of it.
 */
async function byHand(tx, { bill, business, outlet = null }) {
    const id = randomUUID();
    await tx.$executeRaw`INSERT INTO "OutsidePayment" (id,kind,"billId",business,outlet,owner,payer,amount,received,status,version,test,"confirmedAt")
        VALUES (${id},${bill.kind},${bill.id},${business.id},${outlet},${business.userId}::int,${bill.payer}::int,${bill.amount}::numeric,${bill.amount}::numeric,
        ${CONFIRMED},1,${Boolean(business.isTesting)}::boolean,${bill.direct.at ? new Date(bill.direct.at) : null}::timestamptz)`;
    return find(tx, bill.kind, bill.id, { lock: true });
}

/**
 * Write what the shop decided on the latest attempt. `method` is how the money
 * came; null keeps what the attempt says.
 */
async function decide(tx, payment, { status, received: given = null, reason = null, note = null, reviewer, method = null }) {
    const latest = latestOf(payment);
    // It said more had come, and now that the bill is paid: what came stays written.
    const received = status === CONFIRMED && latest.reason === 'MORE' && pesewas(latest.received) > pesewas(given) ? latest.received : given;
    const decided = { ...latest, status, received, reason };
    const sum = total([...payment.attempts.slice(0, -1), decided]);
    const owed = pesewas(payment.amount);
    await tx.$executeRaw`UPDATE "OutsidePaymentAttempt" SET status=${status},received=${received}::numeric,reason=${reason},
        note=${note === null ? null : seal(note)},"reviewedBy"=${reviewer}::int,"reviewedAt"=clock_timestamp(),
        method=COALESCE(${method},method) WHERE id=${latest.id}`;
    await tx.$executeRaw`UPDATE "OutsidePayment" SET status=${status},received=${cedis(sum > owed ? owed : sum)}::numeric,version=version+1,
        "updatedAt"=clock_timestamp(),"confirmedAt"=CASE WHEN ${status}='CONFIRMED' THEN clock_timestamp() ELSE NULL END
        WHERE id=${payment.id}`;
    return find(tx, payment.kind, payment.billId);
}

/**
 * The money arrived for a bill that is gone: everything that came in is owed
 * back, more than the bill too.
 */
async function owe(tx, payment, { received, reviewer, method = null }) {
    const latest = latestOf(payment);
    const before = payment.attempts.length > 1 ? cameIn({ attempts: payment.attempts.slice(0, -1) }) : 0n;
    await tx.$executeRaw`UPDATE "OutsidePaymentAttempt" SET status=${CONFIRMED},received=${received}::numeric,reason=NULL,note=NULL,
        "reviewedBy"=${reviewer}::int,"reviewedAt"=clock_timestamp(),method=COALESCE(${method},method) WHERE id=${latest.id}`;
    await tx.$executeRaw`UPDATE "OutsidePayment" SET status=${REFUND},version=version+1,"updatedAt"=clock_timestamp(),
        "refundState"='OWED',"refundAmount"=${cedis(before + pesewas(received))}::numeric,"refundOwedAt"=clock_timestamp() WHERE id=${payment.id}`;
    return find(tx, payment.kind, payment.billId);
}

/** The bill was settled another way while a proof was open: the shop recorded it by hand. */
async function settledByHand(tx, kind, billId, { reviewer, method = null }) {
    const payment = await find(tx, kind, billId, { lock: true });
    if (!payment || [CONFIRMED, REFUND].includes(payment.status)) return payment;
    return decide(tx, payment, { status: CONFIRMED, received: expectedOf(payment.amount, payment), reviewer, method });
}

/** The shop took its word back: the last proof waits to be checked again. */
async function openAgain(tx, kind, billId) {
    const payment = await find(tx, kind, billId, { lock: true });
    if (!payment || payment.status !== CONFIRMED) return payment;
    if (payment.refundState) reject(409, 'REFUND_OPEN', 'Money for this bill was given back, so it cannot be marked as not paid.');
    const before = total(payment.attempts.slice(0, -1));
    await tx.$executeRaw`UPDATE "OutsidePaymentAttempt" SET status=${WAITING},received=NULL,reason=NULL,note=NULL,"reviewedBy"=NULL,"reviewedAt"=NULL
        WHERE id=${latestOf(payment).id}`;
    await tx.$executeRaw`UPDATE "OutsidePayment" SET status=${WAITING},received=${cedis(before)}::numeric,version=version+1,
        "updatedAt"=clock_timestamp(),"confirmedAt"=NULL WHERE id=${payment.id}`;
    return find(tx, kind, billId);
}

/**
 * Must a booking be kept although its time ran out? While a proof waits, or the
 * shop has part of the money, or it said only just now that something is wrong.
 * The caller holds the booking's row.
 */
const PROBLEM_KEEPS_MS = 30 * 60 * 1000;
async function keepsBooking(db, kind, billId, now = Date.now()) {
    const payment = await find(db, kind, billId);
    if (!payment || [CONFIRMED, REFUND].includes(payment.status)) return payment?.status === CONFIRMED;
    return payment.status === WAITING || pesewas(payment.received) > 0n
        || now - new Date(payment.updatedAt).getTime() < PROBLEM_KEEPS_MS;
}

/**
 * One bill, one way. Called by everything that pays a bill from a balance, with
 * the bill's row held: money the shop already has, or a proof it has to look at
 * first, stops that payment. The other way round, a bill paid in Azaman takes no
 * proof (./kinds: `blocked` and `paid`).
 */
async function refuseSecondPayment(db, kind, billId, { direct = false } = {}) {
    // Written down by the business itself, with no proof sent.
    if (direct) reject(409, 'ALREADY_PAID', 'The business already has the money for this bill.');
    // Older unit adapters have no such table.
    if (!billId || typeof db?.outsidePayment?.findUnique !== 'function') return;
    const payment = await db.outsidePayment.findUnique({ where: { kind_billId: { kind, billId: String(billId) } }, select: { status: true, received: true } });
    if (!payment) return;
    if (payment.status === WAITING) reject(409, 'PAYMENT_BEING_CHECKED', 'Proof was already sent that this was paid to the business. Wait for its answer.');
    if ([CONFIRMED, REFUND].includes(payment.status)) reject(409, 'ALREADY_PAID', 'The business already has the money for this bill.');
    if (Number(payment.received) > 0) reject(409, 'PART_PAID_DIRECTLY', 'The business already has a part of this money. Pay the rest the same way.');
}

const LOG = (db, { actor, action, business, outlet = null, bill, amount = null, reason = null, revision = null, employee = null }) => db.$executeRaw`
    INSERT INTO "ShopPaymentActivity" (actor,action,business,outlet,"orderId","billKind","billId",employee,revision,amount,reason)
    VALUES (${actor}::int,${action},${business},${outlet},${bill.kind === 'ORDER' ? bill.id : null},${bill.kind},${bill.id},${employee},
    ${revision},${amount}::numeric,${reason})`;

module.exports = {
    WAITING, PROBLEM, CONFIRMED, REFUND, pesewas, cedis, find, latestOf, dueOn, expectedOf, plainId, hashOf,
    cameIn, addAttempt, byHand, decide, owe, settledByHand, openAgain, keepsBooking, refuseSecondPayment, log: LOG, seal, read, reject,
};
