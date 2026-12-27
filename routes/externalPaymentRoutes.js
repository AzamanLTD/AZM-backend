'use strict';

const router = require('express').Router();
const { requireDeletionReauth } = require('../middleware/requireDeletionReauth');
const { currentPasswordLimiter } = require('../middleware/rateLimitMiddleware');
const uploadReceipt = require('../middleware/receiptImage');
const { z } = require('zod');
const logger = require('../src/config/logger');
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

function fail(res, status, code, message) {
    return res.status(status).json({ success: false, code, message });
}

router.use(protectActive, (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (!cipher.isKeyAvailable()) return fail(res, 503, 'UNAVAILABLE', 'Payment records are unavailable.');
    next();
});

async function announce(req, record, userId, actorId) {
    const service = req.app.get('notificationService');
    if (!service || !userId) return;
    const body = {
        AWAITING_PROOF: record.kind === 'REQUEST' ? 'A friend requested a payment.' : 'A friend opened a payment record.',
        AWAITING_RECIPIENT: 'A receipt is ready for your review.',
        RECIPIENT_CONFIRMED: 'The recipient confirmed receiving the payment.',
        DISPUTED: 'The recipient disputed the payment. Check the record for details.',
    }[record.status];
    try {
        await service.sendNotification({ userId, actorId, title: 'Payment records', category: 'MONEY',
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

// Tell the other side about a committed Shop receipt or decision. Amounts,
// references and account details stay out of the notice.
async function announceShop(req, orderId, status) {
    const service = req.app.get('notificationService');
    if (!service) return;
    const send = async (userId, body, actionPayload) => {
        try {
            await service.sendNotification({ userId, category: 'MONEY', title: 'Shop payment', body, actionPayload });
        } catch {
            // One failed delivery must not stop the other notices.
            console.warn('Shop payment notification unavailable');
        }
    };
    let people;
    try {
        people = await shop.audience(req.app.get('prisma'), orderId, status);
    } catch {
        console.warn('Shop payment notification unavailable');
        return;
    }
    const review = 'A customer sent a payment receipt. Check that the money reached the store account, then review it in the Business Portal.';
    if (people.owner) await send(people.owner, review, { action: 'VIEW_BUSINESS_ORDER', route: '/business/notifications', orderId });
    for (const id of people.reviewers) await send(id, review, { route: '/notifications' });
    const outcome = {
        RECIPIENT_CONFIRMED: 'The store confirmed receiving your payment.',
        DISPUTED: 'The store reported an issue with your payment. Open the order for details.',
    }[status];
    if (people.buyer && outcome) await send(people.buyer, outcome, { route: '/my-orders', orderId });
}

function handle(fn) {
    return async (req, res) => {
        try {
            const user = Number(req.user.id);
            if (!Number.isSafeInteger(user) || user <= 0) return fail(res, 401, 'SESSION', 'Please sign in.');
            const result = await fn(req.app.get('prisma'), user, req, res);
            if (res.headersSent) return;
            const { notify, quoteRecipient, shopNotice, ...response } = result;
            res.json({ success: true, ...response });
            if (notify) await announce(req, response.record, notify, user);
            if (quoteRecipient) await announceQuote(req, quoteRecipient);
            if (shopNotice) await announceShop(req, shopNotice, response.record.status);
        } catch (error) {
            if (error instanceof store.RecordError) return fail(res, error.status, error.code, error.message);
            if (error?.code === 'DIFFERENT_NAME') {
                return res.status(409).json({ success: false, code: error.code, message: error.message,
                    accountName: error.accountName, businessName: error.businessName });
            }
            if (error instanceof z.ZodError) return fail(res, 400, 'INVALID_INPUT', 'Check the required fields and try again.');
            // Never the message: a refused query can carry account details.
            logger.error({ code: error?.code || error?.name, path: req.route?.path }, '[externalPayment] request failed');
            return fail(res, 503, 'UNAVAILABLE', 'Payment records are unavailable. Refresh before retrying.');
        }
    };
}

router.use('/bills', require('./outsidePaymentRoutes'));

router.get('/method', handle(async (db, user) => ({ method: (await store.methodFor(db, user))?.method ?? null })));
// A receiving destination changes where other people send money. Require
// the account credential even when the phone has recently unlocked.
const confirmDestination = [currentPasswordLimiter, requireDeletionReauth()];
async function destinationNotice(req, userId, method) {
    try {
        const tail = method?.accountNumber.replace(/[^0-9]/g, '').slice(-4);
        await req.app.get('notificationService')?.sendNotification({
            userId, category: 'SECURITY_ACCOUNT', title: 'Receiving details',
            body: method
                ? `Your receiving account changed${tail && tail.length === 4 ? ' to one ending in ' + tail : ''}.`
                : 'Your receiving details were removed.',
            actionPayload: { route: '/payment-requests' },
        });
    } catch {
        logger.warn('Receiving details notification unavailable');
    }
}
router.delete('/method', ...confirmDestination, handle(async (db, user, req) => {
    const removed = await store.removeMethod(db, user);
    if (removed) await destinationNotice(req, user, null);
    return { method: null };
}));
router.put('/method', ...confirmDestination, handle(async (db, user, req) => {
    const given = method.parse(req.body);
    if (given.channel === 'MOMO') {
        const lookup = req.app.get('momoNameLookupService');
        if (lookup?.mode !== 'LIVE') return fail(req.res, 503, 'LOOKUP_UNAVAILABLE', 'Mobile money lookup is unavailable.');
        const found = await lookup.resolveName({ provider: given.provider, phoneNumber: given.accountNumber });
        if (!found.ok || !found.name?.trim() || !found.msisdn || !found.provider ||
            found.name.trim() !== given.accountName) {
            return fail(req.res, 409, 'CHECK_MOMO', 'Check the registered name again before saving.');
        }
        given.provider = found.provider;
        given.accountNumber = found.msisdn;
        given.accountName = found.name.trim();
    }
    const saved = await store.saveMethod(db, user, given);
    await destinationNotice(req, user, saved);
    return { method: saved };
}));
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
const { followReceipt } = require('../services/outsidePayments/orders');
const { startAgain } = require('../services/itemHold');
const receiving = require('../services/receivingAccount');
const { tellOwner } = require('../services/receivingAccountNotice');
const { requireOwnerProof } = require('../middleware/requireOwnerProof');
const PROOF_FIELDS = ['password', 'totpToken', 'pin', 'ssoProvider', 'ssoIdToken'];
const noNotice = () => console.warn('Receiving account notice unavailable');
const { testingOwnerId } = require('../services/businessActor');
// The store's side is its owner or a granted employee, by user id. An admin
// working in one of Azaman's own testing businesses acts as its owner; any
// other admin scope changes nothing here.
const actorFor = async (db, user, req) => {
    if (!req.adminBusinessScope || !req.params.id) return user;
    const order = req.path.startsWith('/shop/orders/')
        ? await db.businessOrder.findUnique({ where: { id: req.params.id }, select: { businessProfileId: true } })
        : { businessProfileId: req.params.id };
    return (order && await testingOwnerId(db, req, order.businessProfileId)) ?? user;
};
const shopRoute = fn => handle(async (db, user, req, res) => {
    const actor = await actorFor(db, user, req);
    return db.$transaction(tx => fn(tx, actor, req, res));
});
router.get('/shop/records', shopRoute((tx, user, req) =>
    shop.buyerRecords(tx, user, z.string().min(1).max(128).optional().parse(req.query.cursor))));
router.get('/shop/business/:id',shopRoute((tx,user,req)=>shop.inbox(tx,user,req.params.id,z.coerce.number().int().min(0).max(100000).parse(req.query.page??0))));

// Where customers pay the business. The name on the account comes from its
// network and never from the request (services/receivingAccount).
const checkInput = z.discriminatedUnion('channel', [
    z.strictObject({ channel: z.literal('MOMO'), network: z.enum(['MTN', 'TELECEL', 'AT']), accountNumber: text(20) }),
    z.strictObject({ channel: z.literal('BANK'), bankCode: text(16), accountNumber: text(30) }),
]);
const saveInput = z.strictObject({ checkToken: text(4000), acceptDifferentName: z.boolean().optional() });
const proofGiven = (req, res) => new Promise((resolve, refused) => {
    requireOwnerProof(req, res, (err) => (err ? refused(err) : resolve(true)));
    res.once('finish', () => resolve(false));
});
router.get('/shop/banks', handle((db, user, req) => receiving.banksToChoose(req.app)));
router.post('/shop/business/:id/method/check', handle((db, user, req) =>
    receiving.checkAccount(db, req.app, { userId: user, business: req.params.id, input: checkInput.parse(req.body) })));
const saveChecked = handle(async (db, user, req, res) => {
    const { checkToken, acceptDifferentName } = saveInput.parse(
        Object.fromEntries(Object.entries(req.body).filter(([key]) => !PROOF_FIELDS.includes(key))));
    const at = { userId: user, business: req.params.id };
    // What the owner must decide comes before the proof, so a code is not spent on a question.
    const ready = await receiving.readyToSave(db, { ...at, checkToken, acceptDifferentName });
    if (!await proofGiven(req, res)) return null;
    const saved = await receiving.saveAccount(db, { ...at, ...ready });
    setImmediate(() => tellOwner(req.app, { ...at, account: saved.account, waiting: saved.waitingForAzaman }).catch(noNotice));
    return saved;
});
// Older portals send a typed name. It is kept for Azaman to check.
const saveTyped = shopRoute(async (tx, user, req) => {
    const given = method.parse(req.body);
    const saved = await shop.configure(tx, user, req.params.id, { method: given });
    setImmediate(() => tellOwner(req.app, { userId: user, business: req.params.id, account: given, waiting: true }).catch(noNotice));
    return saved;
});
router.put('/shop/business/:id/method', (req, res) => (req.body?.checkToken === undefined ? saveTyped : saveChecked)(req, res));
router.delete('/shop/business/:id/method', handle(async (db, user, req, res) => {
    if (!await proofGiven(req, res)) return null;
    const at = { userId: user, business: req.params.id };
    const { removed } = await receiving.removeAccount(db, at);
    if (removed) setImmediate(() => tellOwner(req.app, at).catch(noNotice));
    return { removed };
}));
router.put('/shop/business/:id/grant',shopRoute((tx,user,req)=>
    shop.configure(tx,user,req.params.id,z.strictObject({outlet:text(100),employee:text(100),grant:z.boolean()}).parse(req.body))));
router.get('/shop/orders/:id',shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'read')));
router.post('/shop/orders/:id/quote',shopRoute((tx,user,req)=>shop.payment(tx,user,req.params.id,'quote',
    z.strictObject({outlet:text(100),amount:text(16),total:text(16),version:z.number().int().min(0)}).parse(req.body))));
// An older app shows where to pay only from here on, so the time in which nobody
// else can take the item starts here (services/itemHold).
router.post('/shop/orders/:id/quote/decision',shopRoute(async (tx,user,req)=>{
    const input=z.strictObject({version:z.number().int().positive(),decision:z.enum(['ACCEPTED','DECLINED'])}).parse(req.body);
    const result=await shop.payment(tx,user,req.params.id,'decision',input);
    if(input.decision==='ACCEPTED') await startAgain(tx,req.params.id);
    return result;
}));
router.post('/shop/orders/:id/accept',shopRoute(async (tx,user,req)=>{
    const result=await shop.payment(tx,user,req.params.id,'accept',z.strictObject({outlet:text(100),amount:text(16)}).parse(req.body));
    await startAgain(tx,req.params.id);
    return result;
}));
// Proofs and decisions made here are carried over to the common record
// (services/outsidePayments), where newer apps and portals read them.
router.post('/shop/orders/:id/proof',uploadReceipt,shopRoute(async (tx,user,req)=>{
    const result=await shop.payment(tx,user,req.params.id,'proof',proof.extend({revision:text(100)}).parse(req.body),req.file);
    await followReceipt(tx,req.params.id,{sha256:req.file.sha256});
    return {...result,shopNotice:req.params.id};
}));
router.get('/shop/orders/:id/proof',handle(async (db,user,req,res)=>{
    const file=await db.$transaction(tx=>shop.payment(tx,user,req.params.id,'image'));
    res.set('Content-Security-Policy',"default-src 'none'; sandbox");
    if(req.get('Accept')==='application/json') return {file};
    res.type(file.mime).send(Buffer.from(file.bytes,'base64'));
}));
router.post('/shop/orders/:id/review',shopRoute(async (tx,user,req)=>{
    const {checkedExternally,...body}=req.body??{};
    const result=await shop.payment(tx,user,req.params.id,'review',{...decision.parse(body),checkedExternally});
    await followReceipt(tx,req.params.id);
    return {...result,shopNotice:req.params.id};
}));
router.get('/shop/orders/:id/history',shopRoute(async (tx,user,req)=>{
    const {record}=await shop.payment(tx,user,req.params.id,'read');
    if(record?.role!=='RECIPIENT') store.reject(403,'FORBIDDEN','Unavailable.');
    const history=await tx.$queryRaw`SELECT actor,employee,outlet,"orderId",action,amount::text,reason,created
        FROM "ShopPaymentActivity" WHERE "orderId"=${req.params.id} ORDER BY id`;
    return {history};
}));
module.exports = router;
