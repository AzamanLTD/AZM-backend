'use strict';

// How a request about an order (services/shopOrderProblemService.js) is read, by
// both sides. Apart, because the order's own answer carries it too.

const PROBLEM_SELECT = Object.freeze({
    id: true, orderId: true, what: true, wants: true, note: true, lines: true, status: true, answerNote: true, amountGhs: true,
    answeredAt: true, goods: true, goodsAt: true, createdAt: true,
});

/** As both sides see it. `items`: the order's lines, for their names. */
function problemView(problem, items = []) {
    const name = (id) => items.find((item) => item.id === id)?.name ?? null;
    return {
        id: problem.id, what: problem.what, wants: problem.wants, note: problem.note, createdAt: problem.createdAt, status: problem.status,
        lines: (Array.isArray(problem.lines) ? problem.lines : []).map((line) => ({ itemId: line.itemId, name: name(line.itemId), quantity: line.quantity })),
        answer: problem.answeredAt ? { note: problem.answerNote, amountGhs: problem.amountGhs == null ? null : problem.amountGhs.toFixed(2), at: problem.answeredAt } : null,
        goods: problem.goodsAt ? {
            at: problem.goodsAt, back: (problem.goods?.back || []).map((line) => ({ ...line, name: name(line.itemId) })), given: problem.goods?.given || [],
        } : null,
    };
}

module.exports = { PROBLEM_SELECT, problemView };
