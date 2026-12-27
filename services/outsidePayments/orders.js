'use strict';

// =============================================================================
// A shop order, paid to the shop outside Azaman.
//
// Released apps and portals work with ShopReceipt and /shop/orders/... : one
// picture, one decision. They keep working, both ways round:
//   • a proof or decision made here is also written to ShopReceipt, so the older
//     portal can review it, the older app shows it, the expiry sweep leaves the
//     order alone and hand-over finds the shop's confirmation;
//   • one made through the older routes is taken over here (followReceipt).
//
// The order itself does not move when the money is confirmed. It is handed over
// as before, and that completes it (services/shopFulfilmentService).
//
// Raw SQL, like services/shopReceipts, which calls into this file.
// =============================================================================

const record = require('./record');
const { addIncome } = require('./income');
const { TAKEN_OVER, LINE_SIZE, takeOver } = require('../itemHold');
const { stockKey, changeSize } = require('../sizeStock');
const { isTillOrder } = require('../../src/lib/tillOrder');
const { emitBusinessOrder, EVENTS } = require('../../src/sockets/liveChannels');

const { seal, read } = record;
const TEXT_ONLY = 'No picture: details only';

const addOrderIncome = (tx, { order, business, method, actor, test = false }) => addIncome(tx, {
    business, sourceType: 'ORDER_OUTSIDE', sourceId: order.id, category: 'SHOP_ORDER', amount: order.amount,
    description: `Order ${order.reference} paid by ${method}`,
    metadata: { reference: order.reference, paymentMethod: method, recordedBy: actor, ...(test ? { test: true } : {}) },
});

/**
 * Bring a proof or decision made through the older routes over to the common
 * record. The caller holds the order's row. `sha256` is of the picture as it
 * arrived, when it was sent just now.
 */
async function followReceipt(tx, orderId, { sha256 = null } = {}) {
    const [receipt] = await tx.$queryRaw`SELECT r."orderId",r.business,r.outlet,r.owner,r.buyer,r.amount::text,r.revision,r.version,r.payload,r.image,
        o."orderRef" AS reference FROM "ShopReceipt" r JOIN "BusinessOrder" o ON o.id=r."orderId" WHERE r."orderId"=${orderId}`;
    // Erased with a closed account: nothing left to take over.
    if (!receipt || receipt.version < 2 || !receipt.payload) return;
    const said = read(receipt.payload);
    const bill = { kind: 'ORDER', id: orderId, amount: receipt.amount, payer: receipt.buyer };
    let payment = await record.find(tx, 'ORDER', orderId, { lock: true });
    if (!payment) {
        payment = await record.addAttempt(tx, {
            payment: null, bill, business: { id: receipt.business, userId: receipt.owner }, outlet: receipt.outlet, proof: 'PICTURE',
            details: { transactionId: said.proof.reference, amount: said.proof.amount, senderName: said.proof.sender, paidAt: said.proof.paidAt },
            pictures: receipt.image ? [{ image: receipt.image, sha256 }] : [], due: receipt.amount, revision: receipt.revision, method: await methodOf(tx, receipt),
        });
    }
    if (receipt.version === 3 && payment.status === record.WAITING) {
        const confirmed = said.status === 'RECIPIENT_CONFIRMED';
        payment = await record.decide(tx, payment, {
            status: confirmed ? record.CONFIRMED : record.PROBLEM, reviewer: Number(said.reviewedBy) || receipt.owner,
            received: confirmed ? record.expectedOf(receipt.amount, payment) : (said.dispute?.received ?? null),
            reason: confirmed ? null : said.dispute?.reason ?? 'OTHER', note: said.dispute?.note ?? null,
        });
        if (confirmed) {
            await addOrderIncome(tx, {
                order: { id: orderId, amount: receipt.amount, reference: receipt.reference }, business: receipt.business,
                method: record.latestOf(payment).method, actor: Number(said.reviewedBy) || receipt.owner,
            });
        }
    }
}

async function methodOf(tx, receipt) {
    const [account] = await tx.$queryRaw`SELECT details FROM "ShopReceivingAccount" WHERE business=${receipt.business} AND revision=${receipt.revision}`;
    return account && read(account.details).channel === 'BANK' ? 'BANK' : 'MOMO';
}

/** The branch an order is paid at: the one the shop chose, else the order's own, else its products', else the first that is open. */
async function outletFor(tx, order) {
    const [chosen] = await tx.$queryRaw`SELECT outlet FROM "ShopReceipt" WHERE "orderId"=${order.id}`;
    if (chosen) return chosen.outlet;
    const [named] = await tx.$queryRaw`SELECT l.id FROM "BusinessOrder" o JOIN "BusinessLocation" l ON l.id=o."locationId" AND l."isActive" WHERE o.id=${order.id}`;
    if (named) return named.id;
    const own = await tx.$queryRaw`SELECT DISTINCT l.id FROM "BusinessLocation" l JOIN "BusinessProduct" p ON p."locationId"=l.id
        WHERE l."businessProfileId"=${order.business} AND l."isActive" AND (p.id=${order.productId}
        OR p.id IN (SELECT "productId" FROM "BusinessOrderItem" WHERE "orderId"=${order.id}))`;
    if (own.length === 1) return own[0].id;
    const [first] = await tx.$queryRaw`SELECT id FROM "BusinessLocation" WHERE "businessProfileId"=${order.business} AND "isActive"
        ORDER BY "createdAt",id LIMIT 1`;
    return first?.id ?? null;
}

/** Tell the older routes what happened here. A business with no branch has no ShopReceipt. */
async function writeReceipt(tx, bill, payment, image) {
    if (!payment.outlet || payment.test) return;
    const attempt = record.latestOf(payment);
    const details = read(attempt.details);
    const waiting = payment.status === record.WAITING;
    const before = record.pesewas(payment.amount) - record.pesewas(record.expectedOf(payment.amount, payment));
    const claimed = details.amount ?? attempt.due;
    const payload = {
        id: bill.id, payer: String(payment.payer), recipient: String(payment.owner), createdBy: String(payment.payer), kind: 'SEND', currency: 'GHS',
        amount: payment.amount, description: bill.reference, destinationVersion: attempt.revision, version: waiting ? 2 : 3,
        status: waiting ? 'AWAITING_RECIPIENT' : payment.status === record.CONFIRMED ? 'RECIPIENT_CONFIRMED' : 'DISPUTED',
        proof: {
            assetId: attempt.id, reference: details.transactionId ?? (attempt.proof === 'DETAILS' ? 'Not given' : 'See the picture'), paidAt: details.paidAt ?? '',
            sender: attempt.proof === 'DETAILS' ? TEXT_ONLY : details.senderName ?? 'See the picture',
            // The older page compares with the whole order, so parts received before count too.
            amount: record.cedis(before + record.pesewas(claimed)),
        },
        ...(waiting ? {} : { reviewedBy: String(attempt.reviewedBy) }),
        ...(payment.status === record.CONFIRMED ? { received: payment.amount } : {}),
        ...(payment.status === record.PROBLEM ? {
            dispute: {
                reason: attempt.reason, ...(attempt.note ? { note: read(attempt.note) } : {}), ...(attempt.received ? { received: attempt.received } : {}),
            },
        } : {}),
    };
    const version = payload.version;
    await tx.$executeRaw`INSERT INTO "ShopReceipt" ("orderId",business,buyer,owner,outlet,amount,revision,version,payload,image)
        VALUES (${bill.id},${payment.business},${payment.payer}::int,${payment.owner}::int,${payment.outlet},${payment.amount}::numeric,
        ${attempt.revision},${version}::int,${seal(payload)},${image ?? null})
        ON CONFLICT ("orderId") DO UPDATE SET revision=excluded.revision,version=excluded.version,payload=excluded.payload,
        image=CASE WHEN ${waiting}::boolean THEN excluded.image ELSE "ShopReceipt".image END,updated=NOW()`;
}

/**
 * The shop has another one after all: the order comes back and takes its counted
 * items again. Null, and nothing written, when there are not enough. Otherwise
 * the unpaid orders that made room for it.
 */
async function bringBack(tx, bill) {
    const rows = await tx.$queryRaw`SELECT i."productId" AS id,${LINE_SIZE} AS size,p."sizeStock" IS NOT NULL AS sized,SUM(i.quantity)::int AS units FROM "BusinessOrderItem" i
        JOIN "BusinessProduct" p ON p.id=i."productId" WHERE i."orderId"=${bill.id} AND p."stockQty" IS NOT NULL GROUP BY 1,2,3 ORDER BY 1,2`;
    // Counted by size since, and the line names none: nobody can say which it was.
    if (rows.some((row) => row.sized && row.size === null)) return null;
    const needs = new Map(rows.map(({ id, size, units }) => [stockKey(id, size), { productId: id, size, units }]));
    const taken = await takeOver(tx, { businessProfileId: bill.businessId, buyer: bill.payer, needs });
    for (const { id, size, units } of rows) {
        const moved = size === null
            ? await tx.$executeRaw`UPDATE "BusinessProduct" SET "stockQty"="stockQty"-${units}::int WHERE id=${id} AND "sizeStock" IS NULL AND "stockQty">=${units}::int` === 1
            : await changeSize(tx, { productId: id, size, units: -units });
        if (!moved) return null;
        await tx.$executeRaw`UPDATE "BusinessOrderItem" SET "stockReserved"=true WHERE "orderId"=${bill.id} AND "productId"=${id}`;
    }
    const back = await tx.$executeRaw`UPDATE "BusinessOrder" SET status='AWAITING_PAYMENT',"cancelledAt"=NULL,"cancelReason"=NULL,
        "updatedAt"=clock_timestamp() AT TIME ZONE 'UTC' WHERE id=${bill.id} AND status='CANCELLED'`;
    return back === 1 ? taken : null;
}

const readOrder = (tx, id, lock) => (lock
    ? tx.$queryRaw`SELECT id,"businessProfileId" AS business,"customerId" AS buyer,"orderRef",title,"amountGhs"::text AS amount,status::text AS status,
        currency,"paymentMode","escrowId","productId","cancelReason","cancelledAt","heldUntil","awaitingShop","createdAt" FROM "BusinessOrder" WHERE id=${id} FOR UPDATE`
    : tx.$queryRaw`SELECT id,"businessProfileId" AS business,"customerId" AS buyer,"orderRef",title,"amountGhs"::text AS amount,status::text AS status,
        currency,"paymentMode","escrowId","productId","cancelReason","cancelledAt","heldUntil","awaitingShop","createdAt" FROM "BusinessOrder" WHERE id=${id}`);

async function refusalOf(tx, row, amount) {
    if (row.escrowId || row.paymentMode !== 'DIRECT') return { code: 'PAID_IN_AZAMAN', message: 'This is paid in Azaman, not to the business directly.' };
    if (row.currency !== 'GHS') return { code: 'NOT_IN_CEDIS', message: 'This bill is not in cedis, so it cannot be paid here.' };
    if (!amount) return { code: 'AMOUNT_UNKNOWN', message: 'The amount of this bill is not known. Ask the business.' };
    if (row.status !== 'AWAITING_PAYMENT') return null;
    const [offer] = await tx.$queryRaw`SELECT version FROM "ShopOrderQuote" WHERE "orderId"=${row.id} AND decision IS NULL AND "expiresAt">clock_timestamp()
        AND NOT EXISTS (SELECT 1 FROM "ShopReceipt" WHERE "orderId"=${row.id}) LIMIT 1`;
    if (offer) return { code: 'PRICE_OFFERED', message: 'The shop offered a new price. Answer it first.' };
    return row.awaitingShop ? { code: 'WAITING_FOR_SHOP', message: 'Wait for the shop to accept your order before paying.' } : null;
}

const ORDER = {
    async load(tx, id, { lock }) {
        const [row] = await readOrder(tx, id, lock);
        if (!row || row.buyer == null || isTillOrder(row)) return null;
        if (lock) await followReceipt(tx, id);
        const amount = row.currency === 'GHS' && row.amount && record.pesewas(row.amount) > 0n ? row.amount : null;
        return {
            kind: 'ORDER', id: row.id, businessId: row.business, outlet: await outletFor(tx, row), payer: row.buyer, reference: row.orderRef, title: row.title,
            amount, paid: ['PAID', 'DELIVERED', 'COMPLETED'].includes(row.status), open: row.status === 'AWAITING_PAYMENT',
            blocked: await refusalOf(tx, row, amount),
            closed: row.status === 'CANCELLED' ? {
                reason: { [TAKEN_OVER]: 'TAKEN', UNPAID_TIMEOUT: 'NOT_PAID_IN_TIME' }[row.cancelReason] ?? 'CANCELLED', at: row.cancelledAt,
            } : null,
            heldUntil: row.awaitingShop ? null : row.heldUntil,
            issuedAt: row.createdAt,
            // Only the owner and those they named for the branch, as before.
            rights: [], support: { type: 'ORDER', id: row.id }, row,
        };
    },
    /** The order stays as it is; its hand-over completes it. */
    confirm: (tx, bill, how) => addOrderIncome(tx, { order: bill, business: bill.businessId, method: how.method, actor: how.actor.id, test: how.test }),
    changed(app, bill) {
        emitBusinessOrder(bill.businessId, bill.payer, EVENTS.SHOP_ORDER_UPDATED, { orderId: bill.id, orderRef: bill.reference, status: bill.row.status });
    },
};

module.exports = { ORDER, bringBack, followReceipt, writeReceipt, TEXT_ONLY };
