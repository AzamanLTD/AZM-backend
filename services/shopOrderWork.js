'use strict';

// =============================================================================
// What the person who packs needs beside the order itself, and what both sides see
// of its way: the steps with their times (and, for staff, who took them), the
// branch, and the payment in one word:
//
//   NOT_PAID        nothing sent, or what was sent did not arrive or went back
//   PROOF_TO_CHECK  the customer sent proof and nobody at the shop answered yet
//   CONFIRMED       the shop said the money arrived (or Azaman holds it)
//
// Never CONFIRMED on the customer's word alone.
//
// ShopOrderStep keeps every step ever taken. A step taken back stays in the
// history with who took it back; `standingSteps` is what holds now. Orders from
// before that table only know their present step (shopStage, shopStageAt).
// =============================================================================

const { isTesting } = require('./testingBusiness');

const STEP_SELECT = Object.freeze({ courier: true, step: true, backTo: true, byId: true, createdAt: true });
const BRANCH_SELECT = Object.freeze({ id: true, label: true, address: true, phoneNumber: true });
const LINE_SELECT = Object.freeze({
    id: true, name: true, quantity: true, productId: true, unitPriceGhs: true, lineTotalGhs: true, variants: true, product: { select: { imageUrls: true } },
});

/** Orders with `payment` (their record of outside money) and `people` (names of who took a step) beside them. */
async function withWork(prisma, orders) {
    if (!orders.length) return orders;
    const ids = orders.map((order) => order.id);
    const people = [...new Set(orders.flatMap((order) => (order.steps || []).map((step) => step.byId)).filter((id) => id != null))];
    const [payments, receipts, users, branches] = await Promise.all([
        prisma.outsidePayment.findMany({ where: { kind: 'ORDER', billId: { in: ids } }, select: { billId: true, status: true, test: true } }),
        prisma.shopReceipt.findMany({ where: { orderId: { in: ids }, version: 2 }, select: { orderId: true } }),
        people.length ? prisma.user.findMany({ where: { id: { in: people } }, select: { id: true, displayName: true, username: true } }) : [],
        prisma.businessLocation.groupBy({ by: ['businessProfileId'], where: { businessProfileId: { in: [...new Set(orders.map((order) => order.businessProfileId))] }, isActive: true }, _count: true }),
    ]);
    const paid = new Map(payments.map((payment) => [payment.billId, payment]));
    const sent = new Set(receipts.map((receipt) => receipt.orderId));
    const names = new Map(users.map((user) => [user.id, { id: user.id, name: user.displayName || user.username }]));
    const count = new Map(branches.map((row) => [row.businessProfileId, row._count]));
    for (const order of orders) {
        order.payment = paid.get(order.id) ?? (sent.has(order.id) ? { status: 'WAITING' } : null);
        order.people = names;
        order.branchCount = count.get(order.businessProfileId) || 0;
    }
    return orders;
}

function paymentState(order) {
    if (order.payment?.status === 'WAITING') return 'PROOF_TO_CHECK';
    if (order.payment) return order.payment.status === 'CONFIRMED' ? 'CONFIRMED' : 'NOT_PAID';
    // Held by Azaman, or handed over: hand-over asks for the shop's confirmation.
    if (['PAID', 'DELIVERED', 'COMPLETED'].includes(order.status) && !isTesting(order.businessProfile)) return 'CONFIRMED';
    return 'NOT_PAID';
}

/** The steps that hold now, oldest first: [{ step, at, byId }]. */
function standingSteps(order) {
    const standing = [];
    for (const { step, backTo, byId, createdAt } of order.steps || []) {
        if (step === 'TAKEN_BACK') while (standing.length && standing[standing.length - 1].step !== backTo) standing.pop();
        else if (step !== 'CANCELLED') standing.push({ step, at: createdAt, byId });
    }
    return standing;
}

const personOf = (order, id) => (id == null ? null : order.people?.get(id) ?? null);

/** Everything that happened, oldest first, with who did it. For staff. */
const historyOf = (order) => (order.steps || []).map(({ step, backTo, byId, createdAt, courier }) => ({
    step, backTo: backTo ?? null, at: createdAt, by: personOf(order, byId),
    ...(step === 'OUT_FOR_DELIVERY' && courier ? { courier } : {}),
}));

const branchOf = (order) => (order.location ? { id: order.location.id, label: order.location.label, address: order.location.address, phone: order.location.phoneNumber ?? null } : null);

const CANCELLED_BY = Object.freeze({ BY_SHOP: 'SHOP', BY_CUSTOMER: 'CUSTOMER' });
const cancelledOf = (order) => (order.status !== 'CANCELLED' ? null : {
    at: order.cancelledAt ?? null, by: CANCELLED_BY[order.cancelReason] ?? 'AZAMAN', reason: order.cancelNote ?? null,
});

/** [{ name: 'Size', value: 'M' }] as the customer chose them. */
const optionsOf = (variants) => Object.entries(variants && typeof variants === 'object' && !Array.isArray(variants) ? variants : {})
    .map(([name, value]) => ({ name, value: Array.isArray(value) ? value.join(', ') : String(value) }));

const lineOf = (item) => ({
    id: item.id, name: item.name, quantity: item.quantity, productId: item.productId, options: optionsOf(item.variants),
    imageUrl: (Array.isArray(item.product?.imageUrls) ? item.product.imageUrls : []).find((url) => typeof url === 'string' && url) ?? null,
});

module.exports = { STEP_SELECT, BRANCH_SELECT, LINE_SELECT, withWork, paymentState, standingSteps, personOf, historyOf, branchOf, cancelledOf, lineOf };
