'use strict';

const router = require('express').Router();
const multer = require('multer');
const sharp = require('sharp');
const { z } = require('zod');
const { protectActive } = require('../middleware/banGuardMiddleware');
const store = require('../services/externalPaymentStore');
const cipher = require('../services/crypto/fieldCipher');

const text = max => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f]+$/u);
const method = z.strictObject({
    channel: z.enum(['MOMO', 'BANK']), provider: text(80), accountName: text(120),
    accountNumber: text(40).regex(/^\+?[0-9][0-9 -]{4,38}[0-9]$/),
});
const create = z.strictObject({
    friendshipId: text(100), kind: z.enum(['SEND', 'REQUEST']),
    description: text(240), amount: text(16), clientRequestId: text(100).min(12),
});
const proof = z.strictObject({
    version: z.literal('1').transform(() => 1), sender: text(120),
    reference: text(120), amount: text(16), paidAt: z.iso.datetime({ offset: true }),
});
const decision = z.discriminatedUnion('type', [
    z.strictObject({ version: z.literal(2), type: z.literal('CONFIRM'), received: text(16) }),
    z.strictObject({ version: z.literal(2), type: z.literal('DISPUTE'),
        reason: z.enum(['NOT_RECEIVED', 'LESS', 'MORE', 'OTHER']),
        received: text(16).optional(), note: text(500).optional() }),
]);
const list = z.strictObject({
    friendshipId: text(100).optional(),
    cursor: z.string().regex(/^[1-9]\d{0,18}$/).refine(v => BigInt(v) <= 9223372036854775807n).optional(),
});

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 1, fileSize: 3 * 1024 * 1024, fields: 6, fieldSize: 1024 },
}).single('receipt');

// Decode and re-encode so neither private EXIF/GPS nor arbitrary appended
// data travels with the receipt. Bake the display orientation into the pixels.
async function cleanReceipt(file) {
    const format = { 'image/jpeg': 'jpeg', 'image/png': 'png' }[file?.mimetype];
    if (!format) return false;
    try {
        const image = sharp(file.buffer, { limitInputPixels: 16000000, failOn: 'warning' });
        const info = await image.metadata();
        if (info.format !== format || (info.pages ?? 1) !== 1) return false;
        const bytes = await image.rotate().resize({ width: 3000, height: 3000,
            fit: 'inside', withoutEnlargement: true }).toFormat(format).toBuffer();
        if (bytes.length > 3 * 1024 * 1024) return false;
        file.buffer = bytes;
        return true;
    } catch {
        return false;
    }
}

function fail(res, status, code, message) {
    return res.status(status).json({ success: false, code, message });
}

router.use(protectActive, (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (!cipher.isKeyAvailable()) return fail(res, 503, 'UNAVAILABLE', 'Payment records are unavailable.');
    next();
});

async function announce(req, record, userId) {
    const service = req.app.get('notificationService');
    if (!service || !userId) return;
    const body = {
        AWAITING_PROOF: record.kind === 'REQUEST' ? 'A friend requested a payment.' : 'A friend opened a payment record.',
        AWAITING_RECIPIENT: 'A receipt is ready for your review.',
        RECIPIENT_CONFIRMED: 'The recipient confirmed receiving the payment.',
        DISPUTED: 'The recipient disputed the payment. Check the record for details.',
    }[record.status];
    try {
        await service.sendNotification({ userId, title: 'Payment records', category: 'MONEY',
            body, actionPayload: { route: '/payment-requests' } });
    } catch {
        // A delivery error cannot reverse a committed record or invite a repeat upload.
        console.warn('Payment record notification unavailable');
    }
}

async function announceQuote(req, userId) {
    const service = req.app.get('notificationService');
    if (!service) return;
    try {
        await service.sendNotification({
            userId, category: 'MONEY', title: 'Shop quote',
            body: 'A shop sent a price for your order. Review it in My orders before paying.',
            actionPayload: { action: 'VIEW_SHOP_QUOTE', route: '/my-orders' },
        });
    } catch {
        // The order transaction has already committed. Never invite a duplicate.
        console.warn('Shop quote notification unavailable');
    }
}

function handle(fn) {
    return async (req, res) => {
        try {
            const user = Number(req.user.id);
            if (!Number.isSafeInteger(user) || user <= 0) return fail(res, 401, 'SESSION', 'Please sign in.');
            const result = await fn(req.app.get('prisma'), user, req, res);
            if (res.headersSent) return;
            const { notify, quoteRecipient, ...response } = result;
            res.json({ success: true, ...response });
            if (notify) await announce(req, response.record, notify);
            if (quoteRecipient) await announceQuote(req, quoteRecipient);
        } catch (error) {
            if (error instanceof store.RecordError) return fail(res, error.status, error.code, error.message);
            if (error instanceof z.ZodError) return fail(res, 400, 'INVALID_INPUT', 'Check the required fields and try again.');
            return fail(res, 503, 'UNAVAILABLE', 'Payment records are unavailable. Refresh before retrying.');
        }
    };
}

router.get('/method', handle(async (db, user) => ({ method: (await store.methodFor(db, user))?.method ?? null })));
router.delete('/method', handle(async (db, user) => {
    await store.removeMethod(db, user);
    return { method: null };
}));
router.put('/method', handle(async (db, user, req) => ({
    method: await store.saveMethod(db, user, method.parse(req.body)),
})));
router.get('/', handle((db, user, req) => {
    const query = list.parse(req.query);
    return store.list(db, user, query.friendshipId ?? null, query.cursor);
}));
router.post('/', handle(async (db, user, req) => ({
    ...await store.create(db, user, create.parse(req.body)),
})));
router.get('/:id', handle(async (db, user, req) => ({
    record: await store.detail(db, user, req.params.id),
})));
const uploadReceipt = (req, res, next) => upload(req, res, async err => {
    if (err || !(await cleanReceipt(req.file))) {
        return fail(res, err?.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
            'INVALID_RECEIPT', 'Choose a JPEG or PNG receipt up to 3 MB.');
    }
    next();
});
router.post('/:id/proof', uploadReceipt, handle(async (db, user, req) => ({
    ...await store.change(db, user, req.params.id, proof.parse(req.body), req.file),
})));
router.get('/:id/proof', handle(async (db, user, req, res) => {
    const file = await store.receipt(db, user, req.params.id);
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.type(file.mime).send(file.bytes);
}));
router.post('/:id/review', handle(async (db, user, req) => ({
    ...await store.change(db, user, req.params.id, decision.parse(req.body)),
})));

const shop = require('../services/shopReceipts');
const shopRoute = fn => handle((db, actor, req, res) =>
    db.$transaction(tx => fn(tx, actor, req, res)));
router.get('/shop/business/:id',shopRoute((tx,user,req)=>shop.inbox(tx,user,req.params.id,z.coerce.number().int().min(0).max(100000).parse(req.query.page??0))));
router.put('/shop/business/:id/method',shopRoute((tx,user,req)=>
    shop.configure(tx,user,req.params.id,{method:method.parse(req.body)})));
router.put('/shop/business/:id/grant',shopRoute((tx,user,req)=>
    shop.configure(tx,user,req.params.id,z.strictObject({outlet:text(100),employee:text(100),grant:z.boolean()}).parse(req.body))));
router.get('/shop/orders/:id',shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'read')));
router.post('/shop/orders/:id/quote',shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'quote',
    z.strictObject({outlet:text(100),amount:text(16),total:text(16),version:z.number().int().min(0)}).parse(req.body))));
router.post('/shop/orders/:id/quote/decision',shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'decision',
    z.strictObject({version:z.number().int().positive(),decision:z.enum(['ACCEPTED','DECLINED'])}).parse(req.body))));
router.post('/shop/orders/:id/accept',shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'accept',
    z.strictObject({outlet:text(100),amount:text(16)}).parse(req.body))));
router.post('/shop/orders/:id/proof',uploadReceipt,shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'proof',
    proof.extend({revision:text(100)}).parse(req.body),req.file)));
router.get('/shop/orders/:id/proof',handle(async (db,user,req,res)=>{
    const file=await db.$transaction(tx=>shop.payment(tx,user,req.params.id,'image'));
    res.set('Content-Security-Policy',"default-src 'none'; sandbox");
    if(req.get('Accept')==='application/json') return {file};
    res.type(file.mime).send(Buffer.from(file.bytes,'base64'));
}));
router.post('/shop/orders/:id/review',shopRoute((tx,user,req)=>{
    const {checkedExternally,...body}=req.body??{};
    return shop.payment(tx,user,req.params.id,'review',{...decision.parse(body),checkedExternally});
}));
router.get('/shop/orders/:id/history',shopRoute(async (tx,user,req)=>{
    const {record}=await shop.payment(tx,user,req.params.id,'read');
    if(record?.role!=='RECIPIENT') store.reject(403,'FORBIDDEN','Unavailable.');
    const history=await tx.$queryRaw`SELECT actor,employee,outlet,"orderId",action,amount::text,reason,created
        FROM "ShopPaymentActivity" WHERE "orderId"=${req.params.id} ORDER BY id`;
    return {history};
}));
module.exports = router;
