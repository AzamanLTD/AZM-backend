'use strict';

// /api/external-payments/bills: paying a business outside Azaman, one path for
// every cedi bill (services/outsidePayments). Mounted by externalPaymentRoutes,
// behind its sign-in, no-store and sealing checks.
//
//   GET  /mine?page=                          the customer's payments
//   GET  /business/:businessId?status=&sort=&page=  the shop's, waiting ones first
//        ?kind=SEAT&ids=a,b                 only those of these bills (30 at most)
//   GET  /business/:businessId/counts         how many wait for the shop
//   GET  /:kind/:id                           one bill, as payer or as the shop
//   POST /:kind/:id/proof/details             proof without a picture (JSON)
//   POST /:kind/:id/proof/picture             proof with 1 to 6 (multipart, `receipt`)
//   GET  /:kind/:id/proof/:number/pictures/:position   one of them
//   POST /:kind/:id/nudge                     remind the shop
//   POST /:kind/:id/review                    the shop's answer
//   POST /:kind/:id/refund/sent               the shop sent the money back
//   POST /:kind/:id/refund/received           the customer has it
//   POST /:kind/:id/refund/missing            it did not arrive
//   GET  /:kind/:id/history                   who did what, for the shop

const router = require('express').Router();
const { z } = require('zod');
const logger = require('../src/config/logger');
const { uploadReceipts } = require('../middleware/receiptImage');
const payments = require('../services/outsidePayments');
const refunds = require('../services/outsidePayments/refunds');
const { RecordError } = require('../services/externalPaymentStore');
const { normalizeAmount } = require('../services/paymentRequestService');
const { testingOwnerId } = require('../services/businessActor');

const text = (max) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
const cedis = text(16).transform((value, ctx) => {
    try {
        return normalizeAmount(value);
    } catch {
        ctx.addIssue({ code: 'custom', message: 'amount' });
        return z.NEVER;
    }
});
// As printed: MTN writes 11 digits, Telecel 16 with zeros in front, others letters and dots.
const transactionId = text(40).transform((value) => value.toUpperCase()).pipe(z.string().regex(/^(?=.*[A-Z0-9])[A-Z0-9.]{3,40}$/));
const when = z.iso.datetime({ offset: true });
const id = text(100);
const place = z.object({ kind: z.enum(payments.KIND_NAMES), id });
const pageNumber = z.coerce.number().int().min(0).max(10000).default(0);

// Strict: a whole message, with the customer's balance in it, cannot be sent by accident.
const maskedNumber = text(40).pipe(z.string().regex(/^[0-9*xX•+ -]+$/u));
const fieldNames = z.array(z.enum(['amount', ...payments.DETAIL_FIELDS])).max(payments.DETAIL_FIELDS.length + 1);
// `late`: "I had already paid", for a bill that is closed. Its details are not
// shown any more, so no revision goes with it.
const revisionUnlessLate = (given, ctx) => {
    if (!given.late && !given.revision) ctx.addIssue({ code: 'custom', path: ['revision'], message: 'revision' });
};
const details = z.strictObject({
    version: z.number().int().min(0), revision: text(100).optional(), paidToOldDetails: z.boolean().optional(), late: z.boolean().optional(),
    amount: cedis, transactionId: transactionId.nullish(), reference: text(120).nullish(),
    senderName: text(120).nullish(), senderNumber: maskedNumber.nullish(), senderId: text(40).nullish(),
    receiverName: text(120).nullish(), receiverNumber: maskedNumber.nullish(),
    paidAt: when.nullish(), network: z.enum(['MTN', 'TELECEL', 'AT']).nullish(),
    readBy: z.enum(['PICTURE_TEXT', 'MESSAGE_TEXT', 'TYPED']), typed: fieldNames.optional(),
    // "Send it as it is": the shop is told what is not there.
    incomplete: z.boolean().optional(), missing: fieldNames.optional(),
}).superRefine(revisionUnlessLate).transform((given) => {
    const missing = [...new Set([...(given.missing ?? []), ...(given.transactionId ? [] : ['transactionId'])])].filter((field) => !given[field]);
    return { ...given, typed: [...new Set(given.typed ?? [])].filter((field) => given[field]), missing, incomplete: Boolean(given.incomplete) || missing.length > 0 };
});
const yesOrNo = z.enum(['true', 'false']).transform((value) => value === 'true');
const pictureFields = z.strictObject({
    version: z.string().regex(/^\d{1,9}$/).transform(Number), revision: text(100).optional(),
    paidToOldDetails: yesOrNo.optional(), late: yesOrNo.optional(),
    transactionId: transactionId.optional(), amount: cedis.optional(), senderName: text(120).optional(), paidAt: when.optional(),
}).superRefine(revisionUnlessLate);
const answer = z.discriminatedUnion('type', [
    z.strictObject({
        version: z.number().int().positive(), type: z.literal('CONFIRM'), received: cedis, checkedExternally: z.literal(true),
        method: z.enum(['MOMO', 'BANK', 'CASH']).optional(),
        // Only for a bill that was closed before the money came.
        then: z.enum(['HAND_OVER', 'REFUND']).optional(),
    }),
    z.strictObject({
        version: z.number().int().positive(), type: z.literal('PROBLEM'), reason: z.enum(['NOT_RECEIVED', 'LESS', 'MORE', 'OTHER']),
        received: cedis.optional(), note: text(500).optional(),
    }),
]);

// How much, how, on which day, and the shop's own reference. Released pages send
// only the reference: then it is all that is owed.
const backAgain = z.strictObject({
    // 0 for a payment the shop wrote down itself, with no proof.
    version: z.number().int().min(0), amount: cedis.optional(), method: z.enum(['MOMO', 'BANK', 'CASH']).optional(),
    sentOn: z.iso.date().optional(), reference: text(120).optional(),
});

const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

/** Who asks, and who they act as: an admin works in a testing business as its owner. */
async function whoIs(req) {
    const user = Number(req.user.id);
    const scoped = req.adminBusinessScope?.businessProfileId ?? null;
    const owner = scoped ? await testingOwnerId(req.app.get('prisma'), req, scoped) : null;
    return { user, actorFor: (businessId) => (owner && businessId === scoped ? owner : user) };
}

const handle = (work) => async (req, res) => {
    try {
        const { told, ...body } = await work(req.app.get('prisma'), await whoIs(req), req, res);
        if (res.headersSent) return;
        res.json({ success: true, ...body });
        if (told) await payments.announce(req.app, told);
    } catch (err) {
        if (res.headersSent) {
            logger.error({ err }, '[outsidePayment] after the answer');
            return;
        }
        if (err instanceof z.ZodError) {
            const extra = err.issues.some((issue) => issue.code === 'unrecognized_keys');
            fail(res, 400, extra ? 'UNKNOWN_FIELD' : 'INVALID_INPUT', extra ? 'Send only the fields this page asks for.' : 'Check the fields and try again.');
            return;
        }
        if (err instanceof RecordError || (err.code && Number.isInteger(err.status))) {
            fail(res, err.status, err.code, err.message);
            return;
        }
        logger.error({ err }, '[outsidePayment] request failed');
        fail(res, 503, 'UNAVAILABLE', 'This could not be saved or loaded. Refresh before trying again.');
    }
};

/** The bills a page has on screen, or null for all of them. */
const askedBills = ({ kind, ids }) => (kind === undefined && ids === undefined ? null : {
    kind: place.shape.kind.parse(kind), ids: z.array(id).min(1).max(30).parse(String(ids ?? '').split(',')),
});

router.get('/mine', handle((db, who, req) => payments.mine(db, who, { page: pageNumber.parse(req.query.page) })));
router.get('/business/:businessId', handle((db, who, req) => payments.forBusiness(db, who, {
    businessId: id.parse(req.params.businessId), page: pageNumber.parse(req.query.page),
    status: z.enum(['WAITING', 'ANSWERED', 'PROBLEM', 'CONFIRMED', 'REFUND']).optional().parse(req.query.status) ?? null,
    newest: z.enum(['waiting', 'newest']).optional().parse(req.query.sort) === 'newest', bills: askedBills(req.query),
})));
router.get('/business/:businessId/counts', handle((db, who, req) => payments.countsFor(db, who, { businessId: id.parse(req.params.businessId) })));
router.get('/:kind/:id', handle((db, who, req) => payments.read(db, who, place.parse(req.params))));
router.post('/:kind/:id/proof/details', handle((db, who, req) =>
    payments.sendProof(db, who, { ...place.parse(req.params), proof: 'DETAILS', input: details.parse(req.body) })));
router.post('/:kind/:id/proof/picture', uploadReceipts, handle((db, who, req) =>
    payments.sendProof(db, who, { ...place.parse(req.params), proof: 'PICTURE', input: pictureFields.parse({ ...req.body }), files: req.files })));
router.get('/:kind/:id/proof/:number/pictures/:position', handle(async (db, who, req, res) => {
    const count = z.coerce.number().int().min(1).max(1000);
    const file = await payments.picture(db, who, {
        ...place.parse(req.params), number: count.parse(req.params.number), position: count.parse(req.params.position),
    });
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.type(file.mime).send(file.bytes);
    return {};
}));
router.post('/:kind/:id/nudge', handle((db, who, req) => payments.nudge(db, who, place.parse(req.params))));
router.post('/:kind/:id/review', handle((db, who, req) =>
    payments.review(db, who, { ...place.parse(req.params), input: answer.parse(req.body), name: req.user.username || null, ip: req.ip || null })));
router.post('/:kind/:id/refund/sent', handle((db, who, req) => refunds.sent(db, who, {
    ...place.parse(req.params), input: backAgain.parse(req.body),
})));
router.post('/:kind/:id/refund/received', handle((db, who, req) => refunds.received(db, who, {
    ...place.parse(req.params), input: z.strictObject({ version: z.number().int().positive() }).parse(req.body),
})));
router.post('/:kind/:id/refund/missing', handle((db, who, req) => refunds.missing(db, who, {
    ...place.parse(req.params), input: z.strictObject({ version: z.number().int().positive() }).parse(req.body),
})));
router.get('/:kind/:id/history', handle((db, who, req) => payments.history(db, who, place.parse(req.params))));

module.exports = router;
