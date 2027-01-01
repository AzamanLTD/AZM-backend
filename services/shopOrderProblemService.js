'use strict';

// =============================================================================
// "Something is wrong with this order": the customer asks, the shop answers.
//
//   OPEN        waits for the shop
//   EXCHANGE    the shop gives another one
//   MONEY_BACK  the shop agreed to an amount. It is then owed like any refund
//               (outsidePayments/refunds): the shop sends it itself, writes that
//               it did, and the customer says when it arrived.
//   REFUSED     no, with a reason the customer reads
//   WITHDRAWN   the customer took it back
//
// After EXCHANGE or MONEY_BACK somebody writes, once, what went back on the shelf
// and what was handed out instead. Only counted products move. Something broken
// is simply not put back.
//
// The order's row is locked first in every step, so one request is open at a time
// and two people at the shop cannot both answer it. Asking or answering again in
// the same way finds what is there.
//
// An order paid inside Azaman has its own way: the dispute on its payment.
// =============================================================================

const { randomUUID } = require('node:crypto');
const { parseAmountToPesewas, pesewasToAmountString } = require('./paymentRequestService');
const { isTillOrder } = require('../src/lib/tillOrder');
const payments = require('./outsidePayments');
const { oweAgreed } = require('./outsidePayments/refunds');
const { withRetry } = require('./itemHold');
const { lockOrder } = require('./shopOrderCancelService');
const { ShopFulfilmentError } = require('./shopFulfilmentService');
const { PROBLEM_SELECT, problemView } = require('./shopOrderProblemView');
const { moveStock } = require('./shopStock');
const { lockProducts } = require('./businessOS/stockMovementService');
const { chosenSize } = require('./sizeStock');
const notices = require('./shopOrderNotices');

const WHAT = Object.freeze({
    DAMAGED: 'It is damaged', WRONG_ITEM: 'It is the wrong item', MISSING_ITEM: 'Something is missing',
    NOT_AS_DESCRIBED: 'It is not as described', NOT_RECEIVED: 'It did not arrive', OTHER: 'Something else is wrong',
});
const WANTS = Object.freeze(['EXCHANGE', 'MONEY_BACK']);
const ANSWERS = Object.freeze(['EXCHANGE', 'MONEY_BACK', 'REFUSED']);
const AGREED = Object.freeze(['EXCHANGE', 'MONEY_BACK']);
const MAX_PER_ORDER = 5;
const MAX_NOTE = 500;
const MAX_GIVEN = 20;

const fail = (status, code, message) => { throw new ShopFulfilmentError(status, code, message); };

function noteFrom(raw, { required, words }) {
    const note = typeof raw === 'string' ? raw.trim() : '';
    if (!note && required) fail(400, 'NOTE_REQUIRED', words);
    if (note.length > MAX_NOTE) fail(400, 'NOTE_TOO_LONG', `Keep it to ${MAX_NOTE} letters.`);
    return note || null;
}

/** [{ itemId, quantity }] of this order's own lines; each at most what is left of it. */
function linesOf(raw, items, leftOf = (item) => item.quantity) {
    if (!Array.isArray(raw)) fail(400, 'LINES_INVALID', 'Choose the items it is about.');
    const seen = new Set();
    return raw.map((line) => {
        const item = items.find((one) => one.id === line?.itemId);
        const quantity = Number(line?.quantity);
        if (!item || seen.has(item.id)) fail(400, 'LINES_INVALID', 'Choose items of this order, each once.');
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > leftOf(item)) {
            fail(400, 'QUANTITY_INVALID', leftOf(item) > 0 ? `At most ${leftOf(item)} of ${item.name}.` : `All of ${item.name} already came back.`);
        }
        seen.add(item.id);
        return { itemId: item.id, quantity };
    });
}

const itemsOf = (tx, orderId) => tx.businessOrderItem.findMany({ where: { orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { id: true, name: true, quantity: true, productId: true, variants: true } });

/** The payment of this order the shop said arrived, or null. */
const paidTo = (tx, orderId) => tx.outsidePayment.findFirst({ where: { kind: 'ORDER', billId: orderId, status: 'CONFIRMED' }, select: { id: true } });

/** The customer says what is wrong and what would put it right. */
async function ask(app, { userId, orderId, input = {} }) {
    if (!Object.hasOwn(WHAT, input.what)) fail(400, 'WHAT_REQUIRED', 'Say what is wrong.');
    if (!WANTS.includes(input.wants)) fail(400, 'WANTS_REQUIRED', 'Choose another one, or your money back.');
    const note = noteFrom(input.note, { required: input.what === 'OTHER', words: 'Say what is wrong.' });
    const prisma = app.get('prisma');
    const done = await prisma.$transaction(async (tx) => {
        const order = await lockOrder(tx, orderId);
        if (!order || order.customerId !== userId || isTillOrder(order)) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
        const before = await tx.shopOrderProblem.findMany({ where: { orderId: order.id }, select: { status: true } });
        if (before.some((one) => one.status === 'OPEN')) return { order, already: true };
        if (order.escrowId) fail(409, 'PAID_IN_AZAMAN', 'This order is paid inside Azaman. Open its payment and say what is wrong there.');
        if (['CANCELLED', 'REFUNDED'].includes(order.status)) fail(409, 'ORDER_CLOSED', 'This order was cancelled.');
        const handedOver = order.shopStage === 'HANDED_OVER' || ['COMPLETED', 'DELIVERED'].includes(order.status);
        if (!handedOver && !await paidTo(tx, order.id)) fail(409, 'NOT_YET', 'You can say this once you paid for the order or have it. Until then, write to the shop.');
        if (before.length >= MAX_PER_ORDER) fail(409, 'TOO_MANY', 'You asked about this order several times. Write to the shop instead.');
        const items = await itemsOf(tx, order.id);
        const lines = input.lines === undefined || input.lines === null || input.lines.length === 0
            ? items.map((item) => ({ itemId: item.id, quantity: item.quantity })) : linesOf(input.lines, items);
        const problem = await tx.shopOrderProblem.create({
            data: { id: randomUUID(), orderId: order.id, businessProfileId: order.businessProfileId, customerId: userId, what: input.what, wants: input.wants, note, lines },
        });
        return { order, problem };
    }, payments.TX);
    if (!done.already) setImmediate(() => notices.problemAsked(app, done.order, { problem: done.problem, what: WHAT[done.problem.what] }));
    return { already: Boolean(done.already) };
}

/** Older clients omit the report ID. A supplied ID must never select a later request. */
async function withdraw(app, { userId, orderId, problemId }) {
    if (problemId !== undefined && (typeof problemId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(problemId))) {
        fail(400, 'PROBLEM_ID_INVALID', 'Choose one request to take back.');
    }
    const prisma = app.get('prisma');
    return prisma.$transaction(async (tx) => {
        const order = await lockOrder(tx, orderId);
        if (!order || order.customerId !== userId || isTillOrder(order)) fail(404, 'ORDER_NOT_FOUND', 'Order not found.');
        const where = { orderId: order.id, businessProfileId: order.businessProfileId, customerId: userId };
        if (problemId !== undefined) where.id = problemId;
        const { count } = await tx.shopOrderProblem.updateMany({ where: { ...where, status: 'OPEN' }, data: { status: 'WITHDRAWN' } });
        if (count || problemId === undefined) return { already: count === 0 };
        const report = await tx.shopOrderProblem.findFirst({ where, select: { status: true } });
        if (!report) fail(404, 'REQUEST_NOT_FOUND', 'This request was not found.');
        if (report.status !== 'WITHDRAWN') fail(409, 'ALREADY_ANSWERED', 'The shop already answered this request.');
        return { already: true };
    }, payments.TX);
}

/** The request with its order locked first. Another business's request is not found. */
async function lockProblem(tx, { businessProfileId, problemId }) {
    const id = typeof problemId === 'string' && problemId.length <= 64 ? problemId : '';
    const known = await tx.shopOrderProblem.findFirst({ where: { id, businessProfileId }, select: { orderId: true } });
    if (!known) fail(404, 'REQUEST_NOT_FOUND', 'This request was not found.');
    const order = await lockOrder(tx, known.orderId);
    return { order, problem: await tx.shopOrderProblem.findUnique({ where: { id } }) };
}

function amountFrom(raw) {
    try {
        const pesewas = parseAmountToPesewas(String(raw ?? ''));
        if (pesewas > 0n) return pesewasToAmountString(pesewas);
    } catch (_) { /* said below */ }
    return fail(400, 'AMOUNT_INVALID', 'Say how much you give back, in cedis, for example 25 or 25.50.');
}

/** The shop answers. `mayGiveBack`: this person may agree to give money back. */
async function answer(app, { businessProfileId, problemId, actor, mayGiveBack, input = {} }) {
    if (!ANSWERS.includes(input.answer)) fail(400, 'ANSWER_REQUIRED', 'Choose another one, money back, or no.');
    const note = noteFrom(input.note, { required: input.answer === 'REFUSED', words: 'Say why not. The customer reads it.' });
    const amountGhs = input.answer === 'MONEY_BACK' ? amountFrom(input.amountGhs) : null;
    if (amountGhs && !mayGiveBack) fail(403, 'NOT_ALLOWED', 'You may not agree to give money back. Ask the owner.');
    const prisma = app.get('prisma');
    const done = await prisma.$transaction(async (tx) => {
        const { order, problem } = await lockProblem(tx, { businessProfileId, problemId });
        if (order.customerId === actor.id) fail(403, 'OWN_ORDER', 'You cannot answer a request about your own order.');
        if (problem.status !== 'OPEN') {
            const same = problem.status === input.answer && (problem.amountGhs?.toFixed(2) ?? null) === amountGhs;
            if (same) return { order, already: true };
            fail(409, 'ALREADY_ANSWERED', problem.status === 'WITHDRAWN' ? 'The customer took this request back.' : 'Somebody already answered this request.');
        }
        const owed = amountGhs ? await oweAgreed(tx, { kind: 'ORDER', id: order.id, actor: actor.id, amount: amountGhs }) : null;
        const next = await tx.shopOrderProblem.update({
            where: { id: problem.id }, data: { status: input.answer, answerNote: note, amountGhs, answeredById: actor.id, answeredAt: new Date() },
        });
        return { order, problem: next, owed };
    }, payments.TX);
    if (!done.already) {
        setImmediate(async () => {
            const shop = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { businessName: true } }).catch(() => null);
            await notices.problemAnswered(app, done.order, { problem: done.problem, shopName: shop?.businessName });
            if (done.owed) await payments.announce(app, done.owed).catch(() => {});
        });
    }
    return { already: Boolean(done.already), orderId: done.order.id };
}

/** Units of each line that already went back on the shelf. */
async function backBefore(tx, orderId) {
    const rows = await tx.shopOrderProblem.findMany({ where: { orderId, goodsAt: { not: null } }, select: { goods: true } });
    const back = new Map();
    for (const { goods } of rows) for (const line of goods?.back || []) back.set(line.itemId, (back.get(line.itemId) || 0) + line.quantity);
    return back;
}

function givenFrom(raw, status) {
    if (raw === undefined || raw === null || raw.length === 0) return [];
    if (status !== 'EXCHANGE') fail(400, 'NOTHING_TO_GIVE', 'Only an exchange hands out something instead.');
    if (!Array.isArray(raw) || raw.length > MAX_GIVEN) fail(400, 'GIVEN_INVALID', 'Choose what you handed out instead.');
    return raw.map((line) => {
        const quantity = Number(line?.quantity);
        if (typeof line?.productId !== 'string' || !line.productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) {
            fail(400, 'GIVEN_INVALID', 'Choose what you handed out instead, and how many.');
        }
        return { productId: line.productId, quantity, ...(typeof line.size === 'string' && line.size ? { size: line.size.slice(0, 80) } : {}) };
    });
}

/** What came back onto the shelf and what was handed out instead. Once for a request. */
async function goods(app, { businessProfileId, problemId, actor, ip, input = {} }) {
    const prisma = app.get('prisma');
    return withRetry(() => prisma.$transaction(async (tx) => {
        const { order, problem } = await lockProblem(tx, { businessProfileId, problemId });
        if (problem.goodsAt) return { already: true, orderId: order.id };
        if (!AGREED.includes(problem.status)) fail(409, 'NOT_AGREED', 'Answer the customer first: another one, or money back.');
        const items = await itemsOf(tx, order.id);
        const before = await backBefore(tx, order.id);
        const back = linesOf(input.back ?? [], items, (item) => item.quantity - (before.get(item.id) || 0));
        const given = givenFrom(input.given, problem.status);
        if (!back.length && !given.length) fail(400, 'NOTHING_CHOSEN', 'Choose what came back or what you handed out.');
        const products = await lockProducts(tx, businessProfileId, [...items, ...given].map((line) => line.productId));
        const moves = [
            // Back into the size it was sold in.
            ...back.map((line) => {
                const item = items.find((one) => one.id === line.itemId);
                return { productId: item.productId, size: chosenSize(products.get(item.productId), item.variants), units: line.quantity };
            }).filter((move) => move.productId),
            ...given.map((line) => ({ productId: line.productId, size: line.size, units: -line.quantity })),
        ];
        // Compare only the lines being moved, under the product and order
        // locks. A product can have changed outlets since the original sale.
        for (const move of moves) {
            const shelf = products.get(move.productId)?.locationId;
            if (shelf && shelf !== order.locationId) {
                fail(409, 'NOT_AT_THIS_BRANCH', 'This item belongs to another branch. Check the order and the stock before continuing.');
            }
        }
        const moved = await moveStock(tx, { businessProfileId, moves, actor, ip, why: { orderId: order.id, orderRef: order.orderRef, problemId: problem.id } });
        const nameOf = (id) => moved.find((one) => one.productId === id)?.name ?? null;
        await tx.shopOrderProblem.update({
            where: { id: problem.id },
            data: { goods: { back, given: given.map((line) => ({ ...line, name: nameOf(line.productId) })) }, goodsById: actor.id, goodsAt: new Date() },
        });
        return { already: false, orderId: order.id };
    }, payments.TX));
}

/** The shop's list: what waits for an answer, oldest first; or what was answered, newest first. */
async function listForShop(prisma, { businessProfileId, view = 'open', limit }) {
    const open = view !== 'done';
    const rows = await prisma.shopOrderProblem.findMany({
        where: { businessProfileId, status: open ? 'OPEN' : { in: [...ANSWERS] } },
        orderBy: open ? [{ createdAt: 'asc' }, { id: 'asc' }] : [{ answeredAt: 'desc' }, { id: 'desc' }],
        take: Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100),
        select: { ...PROBLEM_SELECT, order: { select: { id: true, orderRef: true, items: { select: { id: true, name: true } }, customer: { select: { id: true, displayName: true } } } } },
    });
    return rows.map(({ order, ...row }) => ({
        ...problemView(row, order.items), order: { id: order.id, orderRef: order.orderRef },
        customer: order.customer ? { id: order.customer.id, displayName: order.customer.displayName || null } : null,
    }));
}

module.exports = { WHAT, WANTS, ANSWERS, ask, withdraw, answer, goods, listForShop };
