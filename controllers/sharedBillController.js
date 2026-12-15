// controllers/sharedBillController.js
// =============================================================================
// Shared bills and "pay for me" (services/sharedBillService). Every refusal
// carries a `code`; the app words its own messages from it. Notifications and
// socket events go out after a transaction has committed, never inside it.
// =============================================================================
'use strict';

const sharedBills = require('../services/sharedBillService');
const logger = require('../src/config/logger');

const prismaOf = (req) => req.prisma || req.app.get('prisma');
const ioOf = (req) => (req.app && typeof req.app.get === 'function'
    ? (req.app.get('socketio') || req.app.get('io'))
    : undefined);

const refuse = (res, err, where) => {
    if (err && err.httpStatus) {
        const { httpStatus, code, message, totalGhs, sumGhs, differenceGhs, requestStatus, tabId, amountGhs } = err;
        return res.status(httpStatus).json({
            success: false,
            code,
            message,
            ...(totalGhs !== undefined ? { totalGhs, sumGhs, differenceGhs } : {}),
            ...(requestStatus ? { requestStatus } : {}),
            ...(tabId ? { tabId } : {}),
            ...(amountGhs !== undefined ? { amountGhs } : {}),
            ...(err.kycLimit ? err.kycLimit : {}),
        });
    }
    logger.error({ err }, `[sharedBill.${where}] failed`);
    return res.status(500).json({ success: false, message: 'Something went wrong with this bill. Nothing was charged. Please try again.' });
};

// GET /api/shared-bills/dine-in/:tabId
exports.getDineInBill = async (req, res) => {
    try {
        const bill = await sharedBills.getDineInBill(prismaOf(req), { tabId: req.params.tabId, viewerId: req.user.id });
        return res.json({ success: true, ...bill });
    } catch (err) { return refuse(res, err, 'getDineInBill'); }
};

// PUT /api/shared-bills/dine-in/:tabId/split { mode, amounts? } — the host only.
exports.setDineInSplit = async (req, res) => {
    try {
        const body = req.body || {};
        const out = await sharedBills.setDineInSplit(prismaOf(req), {
            tabId: req.params.tabId,
            userId: req.user.id,
            mode: body.mode,
            amounts: body.amounts,
        });
        sharedBills.announceSplitChanged(prismaOf(req), ioOf(req), out)
            .catch((err) => logger.warn({ err }, '[sharedBill] announce split failed'));
        return res.json({ success: true, ...out.view });
    } catch (err) { return refuse(res, err, 'setDineInSplit'); }
};

// PUT /api/shared-bills/dine-in/:tabId/lines/:itemId { action: CLAIM | UNCLAIM | SHARE } — anyone at the table.
exports.setLineSplit = async (req, res) => {
    try {
        const out = await sharedBills.setLineSplit(prismaOf(req), {
            tabId: req.params.tabId,
            userId: req.user.id,
            itemId: req.params.itemId,
            action: (req.body || {}).action,
        });
        sharedBills.emitBillChanged(ioOf(req), {
            tabId: req.params.tabId,
            participantIds: out.people.map((p) => p.userId),
            cancelled: out.cancelled,
        });
        return res.json({ success: true, ...out.view });
    } catch (err) { return refuse(res, err, 'setLineSplit'); }
};

const settle = async (req, res, run, where) => {
    try {
        const out = await run();
        if (!out.replay) {
            sharedBills.announcePayment(prismaOf(req), ioOf(req), out.notify)
                .catch((err) => logger.warn({ err }, '[sharedBill] announce failed'));
        }
        return res.json(out.response);
    } catch (err) { return refuse(res, err, where); }
};

// POST /api/shared-bills/dine-in/:tabId/pay { shareId?, expectedAmountGhs? }
exports.payMyShare = (req, res) => settle(req, res, () => sharedBills.payMyShare(prismaOf(req), {
    tabId: req.params.tabId,
    payerId: req.user.id,
    shareId: (req.body && req.body.shareId) || null,
    expectedAmountGhs: (req.body && req.body.expectedAmountGhs) ?? null,
    financialOperation: res.locals?.financialOperation || null,
}), 'payMyShare');

// POST /api/shared-bills/dine-in/:tabId/pay-rest { expectedAmountGhs? } — "I'll get this".
exports.payRest = (req, res) => settle(req, res, () => sharedBills.payRest(prismaOf(req), {
    tabId: req.params.tabId,
    payerId: req.user.id,
    expectedAmountGhs: (req.body && req.body.expectedAmountGhs) ?? null,
    financialOperation: res.locals?.financialOperation || null,
}), 'payRest');

// POST /api/shared-bills/requests/:requestId/pay — the friend pays.
exports.payRequest = async (req, res) => {
    const prisma = prismaOf(req);
    const request = await prisma.sharedBillPayRequest.findUnique({
        where: { id: String(req.params.requestId || '') },
        select: { id: true, shareId: true, payerId: true },
    }).catch(() => null);
    if (!request || request.payerId !== req.user.id) {
        return res.status(404).json({ success: false, code: 'REQUEST_NOT_FOUND', message: 'This request was not found.' });
    }
    return settle(req, res, () => sharedBills.payShare(prisma, {
        shareId: request.shareId,
        payerId: req.user.id,
        payRequestId: request.id,
        financialOperation: res.locals?.financialOperation || null,
    }), 'payRequest');
};

// POST /api/shared-bills/dine-in/:tabId/ask-friend { friendUserId, shareId? }
exports.askFriend = async (req, res) => {
    try {
        const body = req.body || {};
        const out = await sharedBills.askFriend(prismaOf(req), {
            tabId: req.params.tabId,
            requesterId: req.user.id,
            friendUserId: body.friendUserId,
            shareId: body.shareId || null,
        });
        sharedBills.announceRequest(prismaOf(req), ioOf(req), out)
            .catch((err) => logger.warn({ err }, '[sharedBill] announce request failed'));
        return res.status(201).json({ success: true, request: out.request, messageId: out.message.id });
    } catch (err) { return refuse(res, err, 'askFriend'); }
};

// GET /api/shared-bills/requests/:requestId
exports.getRequest = async (req, res) => {
    try {
        const request = await sharedBills.getRequest(prismaOf(req), { requestId: req.params.requestId, userId: req.user.id });
        return res.json({ success: true, request });
    } catch (err) { return refuse(res, err, 'getRequest'); }
};

const respond = (action) => async (req, res) => {
    try {
        const out = await sharedBills.respondToRequest(prismaOf(req), { requestId: req.params.requestId, userId: req.user.id, action });
        if (out.changed) {
            sharedBills.announceResponse(prismaOf(req), ioOf(req), out.request)
                .catch((err) => logger.warn({ err }, '[sharedBill] announce response failed'));
        }
        return res.json({ success: true, request: out.request });
    } catch (err) { return refuse(res, err, `respond.${action}`); }
};

// POST /api/shared-bills/requests/:requestId/decline — the friend says no.
exports.declineRequest = respond('decline');
// POST /api/shared-bills/requests/:requestId/cancel — the sender takes it back.
exports.cancelRequest = respond('cancel');

// GET /api/shared-bills/payments/:paymentId/receipt
exports.getReceipt = async (req, res) => {
    try {
        const receipt = await sharedBills.getReceipt(prismaOf(req), { paymentId: req.params.paymentId, userId: req.user.id });
        return res.json({ success: true, receipt });
    } catch (err) { return refuse(res, err, 'getReceipt'); }
};

// DELETE /api/shared-bills/dine-in/:tabId/guests/:userId — host removes, or guest leaves.
exports.removeGuest = async (req, res) => {
    try {
        const out = await sharedBills.removeGuest(prismaOf(req), {
            tabId: req.params.tabId,
            actorId: req.user.id,
            guestUserId: req.params.userId,
        });
        sharedBills.announceGuestRemoved(prismaOf(req), ioOf(req), out)
            .catch((err) => logger.warn({ err }, '[sharedBill] announce removal failed'));
        return res.json({ success: true, tabId: out.tabId, guestId: out.guestId, status: out.status, splitReset: out.splitReset });
    } catch (err) { return refuse(res, err, 'removeGuest'); }
};
