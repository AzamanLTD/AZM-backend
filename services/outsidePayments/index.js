'use strict';

// =============================================================================
// PAYING A BUSINESS OUTSIDE AZAMAN. One path for every cedi bill.
//
// Azaman takes no payment. It shows where to pay, carries the customer's word
// to the shop, and carries the shop's answer back:
//
//   TO_PAY   the customer sees the shop's approved account, the amount and the
//            reference to write. With no approved account: "Pay at the business".
//   WAITING  they sent proof: a PICTURE, or only the DETAILS (no picture leaves
//            the phone). It is their word until the shop has looked at its own
//            account.
//   PROBLEM  the shop did not find it, or found less, more, or something else.
//            The customer sees why and can send proof again. "Less" counts: only
//            the rest is owed.
//   PAID     the shop said the money is in its account. Only then does the bill
//            turn paid, with one line in the shop's income book.
//   CLOSED   the bill was cancelled, is over, or somebody else bought the item
//            (services/itemHold). Where to pay is not shown any more.
//   REFUND   all of the money goes back: it came after that, or the shop called
//            off what was paid. REFUNDED once the customer has it. When only a
//            part goes back the bill stays PAID and `refund` says how far it is.
//
// MONEY THAT COMES TOO LATE. For 30 days the customer of a closed bill can still
// say "I had already paid", with proof. The shop then hands over the item after
// all, when it has another, or owes the money back (./refunds).
//
// WHAT THIS GUARDS AGAINST. A picture or a message proves nothing, so a proof
// never pays anything, and the shop is told each time to check its own account.
// The same transaction ID on another bill of the business is pointed out to the
// shop, never to the customer. Details that changed after the customer saw them
// are refused, unless they say they already paid to the earlier ones.
//
// A testing business walks the same path with details nobody can pay to.
//
// `who` is { user, actorFor(businessId) }: the person, and who they act as in a
// business (an admin in one of Azaman's testing businesses acts as its owner).
// =============================================================================

const { Prisma } = require('@prisma/client');
const { reject } = require('../externalPaymentStore');
const { testingTag } = require('../testingBusiness');
const record = require('./record');
const KINDS = require('./kinds');
const { bringBack, followReceipt, writeReceipt } = require('./orders');
const { tellThoseWhoLost } = require('../itemHold');
const { reviewerIn, mayReview, tell } = require('./people');
const { issued, shown, fingerprintOf, historyOf } = require('./history');
const { TEST_DETAILS, accountOf, keepVersions, wasApproved, lastShown, detailsBehind } = require('./accounts');
const { RECEIVED, isWhole, leftOf, mostOf, refundView } = require('./refundState');

const { WAITING, PROBLEM, CONFIRMED, REFUND } = record;
const KIND_NAMES = Object.freeze(Object.keys(KINDS));
const MAX_ATTEMPTS = 5;
const MINUTE = 60 * 1000;
// How long to wait before each reminder to the shop.
const NUDGE_AFTER = Object.freeze([5 * MINUTE, 15 * MINUTE]);
const ASK_AZAMAN_AFTER = 30 * MINUTE;
const REFUND_LONG_AFTER = 48 * 60 * MINUTE;
const LATE_FOR = 30 * 24 * 60 * MINUTE;
const CLOCK_SKEW = 5 * MINUTE;
const TX = Object.freeze({ maxWait: 15000, timeout: 20000 });
const PAGE = 30;
/** What a payment message can say, beside its amount. Never a balance. */
const DETAIL_FIELDS = Object.freeze([
    'transactionId', 'reference', 'senderName', 'senderNumber', 'senderId', 'receiverName', 'receiverNumber', 'network', 'paidAt',
]);

const TEST_NOTICE = 'This is a test shop. Do not send money.';

const BUSINESS = {
    id: true, userId: true, bizId: true, businessName: true, logoUrl: true, brandAccentColor: true, adAccentColor: true, isTesting: true, isSuspended: true,
};

const missing = () => reject(404, 'NOT_FOUND', 'This bill is not available.');
const stale = () => reject(409, 'STALE_RECORD', 'This changed. Refresh before continuing.');

async function open(tx, { kind, id, lock = true }) {
    const adapter = KINDS[kind];
    const bill = adapter ? await adapter.load(tx, id, { lock }) : null;
    if (!bill) missing();
    const business = await tx.businessProfile.findUnique({ where: { id: bill.businessId }, select: BUSINESS });
    if (!business) missing();
    const payment = await record.find(tx, kind, id, { lock });
    return { adapter, bill, business, payment };
}

/** The branch: the bill's own, or the only one the business has. */
async function outletOf(tx, bill) {
    if (bill.outlet) return bill.outlet;
    const places = await tx.businessLocation.findMany({ where: { businessProfileId: bill.businessId, isActive: true }, select: { id: true }, take: 2 });
    return places.length === 1 ? places[0].id : null;
}

function stateOf(bill, payment) {
    if (isWhole(payment)) return payment.refundState === RECEIVED ? 'REFUNDED' : 'REFUND';
    if (bill.paid || payment?.status === CONFIRMED) return 'PAID';
    if (payment) return payment.status;
    return bill.open ? 'TO_PAY' : 'CLOSED';
}

/** Can the customer still say they paid for this closed bill? */
const mayBeLate = (bill, payment, now) => Boolean(bill.closed && bill.amount && !bill.blocked && now - new Date(bill.closed.at ?? now).getTime() < LATE_FOR
    && (payment?.attempts.length ?? 0) < MAX_ATTEMPTS && (!payment || payment.status === PROBLEM));

/** Whose the counted items are now: nobody else's, this buyer's until wanted, or kept for a proof. */
function holdOf(bill, payment, now) {
    if (!bill.heldUntil || !bill.open || payment?.status === CONFIRMED) return null;
    if (payment) return { until: null, state: 'KEPT' };
    return { until: at(bill.heldUntil), state: new Date(bill.heldUntil).getTime() > now ? 'HELD' : 'UNTIL_WANTED' };
}

/** Why the customer cannot pay this now, or null. */
function refusal(bill, business, payment) {
    if (bill.blocked) return bill.blocked;
    if (!bill.open) return { code: 'BILL_CLOSED', message: 'This bill can no longer be paid.' };
    if (bill.payer === business.userId) return { code: 'OWN_BUSINESS', message: 'You cannot pay your own business.' };
    if (business.isSuspended) return { code: 'BUSINESS_SUSPENDED', message: 'This business cannot take payments now.' };
    if (payment && payment.attempts.length >= MAX_ATTEMPTS) return { code: 'TOO_MANY_PROOFS', message: 'You have sent proof several times. Ask Azaman to help.' };
    return null;
}

const at = (time) => (time ? new Date(time).toISOString() : null);

function attemptView(attempt, { forShop, paidTo, names }) {
    const proof = attempt.details ? record.read(attempt.details) : {};
    return {
        number: attempt.number,
        proof: attempt.proof,
        status: attempt.status,
        sentAt: at(attempt.createdAt),
        // What was still owed when it was sent.
        due: attempt.due,
        amount: proof.amount ?? null,
        ...Object.fromEntries(DETAIL_FIELDS.map((field) => [field, proof[field] || null])),
        readBy: proof.readBy ?? null,
        // What the customer wrote by hand, and what they did not have.
        typed: proof.typed ?? [],
        incomplete: Boolean(proof.incomplete),
        missing: proof.missing ?? [],
        pictures: attempt.pictures.map((p) => ({ number: p.number, ...(forShop ? { sha256: p.sha256 } : {}) })),
        paidToOldDetails: attempt.paidToOldDetails,
        // Where the customer was told to pay, as it was then. Null when nothing was kept.
        paidTo: paidTo(attempt.revision),
        reviewedAt: at(attempt.reviewedAt),
        received: attempt.received,
        problem: attempt.status === PROBLEM
            ? { reason: attempt.reason, received: attempt.received, note: attempt.note ? record.read(attempt.note) : null } : null,
        ...(forShop ? { method: attempt.method, reviewedBy: names.get(attempt.reviewedBy) ?? null, amountDiffers: proof.amount != null && proof.amount !== attempt.due } : {}),
    };
}

function nudgeOf(payment, now) {
    const latest = record.latestOf(payment);
    if (payment?.status !== WAITING || !latest) return null;
    const wait = NUDGE_AFTER[latest.nudges];
    if (wait === undefined) return { left: 0, from: null, canNow: false };
    const from = new Date(latest.nudgedAt || latest.createdAt).getTime() + wait;
    return { left: NUDGE_AFTER.length - latest.nudges, from: at(from), canNow: now >= from };
}

/** From when both sides are pointed to Azaman, and what a message to it can name. */
function askAzamanOf(bill, payment, now) {
    const goesBack = Boolean(payment?.refundState) && payment.refundState !== RECEIVED;
    if (!payment || (!goesBack && (bill.paid || [CONFIRMED, REFUND].includes(payment.status)))) return null;
    const time = (value) => new Date(value).getTime();
    // The shop said it was sent, and it did not arrive.
    const atOnce = goesBack ? refundView(payment).missing : payment.status === PROBLEM;
    let from = time(payment.updatedAt);
    if (!atOnce) from = goesBack ? time(payment.refundOwedAt) + REFUND_LONG_AFTER : time(record.latestOf(payment).createdAt) + ASK_AZAMAN_AFTER;
    return { from: at(from), now: atOnce || now >= from, kind: 'PROBLEM', topic: 'PAYMENTS', link: bill.support };
}

const common = ({ bill, business, payment }) => {
    const state = stateOf(bill, payment);
    const amount = bill.amount ?? payment?.amount ?? null;
    return {
        kind: bill.kind,
        id: bill.id,
        reference: bill.reference,
        title: bill.title,
        business: {
            id: business.id, bizId: business.bizId, name: business.businessName, logoUrl: business.logoUrl || null,
            // The shop's own colour, chosen as on an invoice (businessInvoiceService).
            accentColor: business.brandAccentColor || business.adAccentColor || null, ...testingTag(business),
        },
        currency: 'GHS',
        amount,
        received: payment ? payment.received : '0.00',
        due: ['PAID', 'REFUND', 'REFUNDED'].includes(state) ? '0.00' : amount && record.dueOn(amount, payment),
        state,
        billOpen: bill.open,
        closed: bill.closed ? { reason: bill.closed.reason, at: at(bill.closed.at) } : null,
        refund: refundView(payment),
        version: payment ? payment.version : 0,
        test: business.isTesting,
        notice: business.isTesting ? TEST_NOTICE : null,
        updatedAt: at(payment?.updatedAt),
        confirmedAt: at(payment?.confirmedAt),
    };
};

async function customerView(tx, { bill, business, payment }, now, { keep = false } = {}) {
    const base = common({ bill, business, payment });
    const toPay = ['TO_PAY', PROBLEM].includes(base.state) && !bill.closed;
    const why = toPay ? refusal(bill, business, payment) : null;
    const owes = toPay && !why && base.due !== '0.00';
    const account = owes ? await accountOf(tx, business) : null;
    const nudge = nudgeOf(payment, now);
    const ask = askAzamanOf(bill, payment, now);
    const paidTo = await detailsBehind(tx, business, (payment?.attempts ?? []).map((attempt) => attempt.revision));
    // `keep`: this is the customer looking, with the bill held.
    if (keep && account) await shown(tx, { bill, business, revision: account.revision, outlet: payment?.outlet ?? bill.outlet });
    return {
        ...base,
        role: 'PAYER',
        fingerprint: await fingerprintOf(tx, bill),
        // Shown only while there is something to pay and it can be paid.
        details: account ? { ...account.details, revision: account.revision } : null,
        payAtBusiness: owes && !account,
        hold: holdOf(bill, payment, now),
        blocked: why ? { code: why.code, message: why.message, instead: why.instead ?? null } : null,
        next: [
            ...(owes && account ? ['SEND_PROOF'] : []),
            ...(why?.code === 'PRICE_OFFERED' ? ['ANSWER_OFFER'] : []),
            ...(mayBeLate(bill, payment, now) ? ['ALREADY_PAID'] : []),
            ...(['OWED', 'SENT'].includes(payment?.refundState) ? ['REFUND_RECEIVED'] : []),
            ...(payment?.refunds.some((row) => row.state === 'SENT') ? ['REFUND_MISSING'] : []),
            ...(nudge?.canNow ? ['NUDGE'] : []),
            ...(ask?.now ? ['ASK_AZAMAN'] : []),
        ],
        attemptsLeft: Math.max(MAX_ATTEMPTS - (payment?.attempts.length ?? 0), 0),
        attempts: (payment?.attempts ?? []).map((attempt) => attemptView(attempt, { forShop: false, paidTo })),
        nudge: nudge && { left: nudge.left, from: nudge.from },
        askAzaman: ask,
    };
}

/**
 * Other bills where the same transaction ID or the same picture came first. A
 * warning for the shop, never a refusal. Of a bill at another business only the
 * fact is said.
 */
async function usedBefore(tx, { bill, payment }, attempt) {
    const files = attempt.pictures.map((p) => p.sha256).filter(Boolean);
    if (!attempt.transactionHash && !files.length) return [];
    const rows = await tx.$queryRaw`SELECT p.kind,p."billId",p.payer,p.status,a."createdAt",a.business=${payment.business} AS here,
            COALESCE(a."transactionHash"=${attempt.transactionHash},false) AS "sameId"
        FROM "OutsidePaymentAttempt" a JOIN "OutsidePayment" p ON p.id=a."paymentId"
        WHERE p.id<>${payment.id} AND a."createdAt"<=${attempt.createdAt} AND (
            (a.business=${payment.business} AND a."transactionHash"=${attempt.transactionHash})
            OR EXISTS (SELECT 1 FROM "OutsidePaymentPicture" f WHERE f."attemptId"=a.id AND f.sha256=ANY(${files}::text[])))
        ORDER BY a."createdAt" LIMIT 5`;
    const out = [];
    for (const row of rows) {
        const same = row.sameId ? 'TRANSACTION_ID' : 'PICTURE';
        if (!row.here) {
            out.push({ same, elsewhere: true, kind: null, id: null, reference: null, sentAt: at(row.createdAt), confirmed: row.status === CONFIRMED, sameCustomer: row.payer === bill.payer });
            continue;
        }
        const other = await KINDS[row.kind].load(tx, row.billId, { lock: false });
        out.push({
            same, elsewhere: false, kind: row.kind, id: row.billId, reference: other?.reference ?? null, sentAt: at(row.createdAt),
            confirmed: row.status === CONFIRMED, sameCustomer: row.payer === bill.payer,
        });
    }
    return out;
}

async function shopView(tx, { bill, business, payment }, now, { latestOnly = false } = {}) {
    const customer = await tx.user.findUnique({ where: { id: bill.payer }, select: { id: true, username: true, displayName: true, profilePictureUrl: true } });
    const latest = record.latestOf(payment);
    const undecided = Boolean(payment) && [WAITING, PROBLEM].includes(payment.status) && !bill.paid;
    const read = latestOnly && latest ? [latest] : payment?.attempts ?? [];
    const paidTo = await detailsBehind(tx, business, read.map((attempt) => attempt.revision));
    const names = await namesOf(tx, read.map((attempt) => attempt.reviewedBy));
    const attempts = [];
    for (const attempt of read) {
        attempts.push({ ...attemptView(attempt, { forShop: true, paidTo, names }), usedBefore: await usedBefore(tx, { bill, payment }, attempt) });
    }
    const left = payment ? leftOf(payment) : 0n;
    // Also what the shop wrote down itself, with no proof sent.
    const most = payment ? ([CONFIRMED, REFUND].includes(payment.status) ? mostOf(payment) : 0n) : bill.direct && bill.amount ? record.pesewas(bill.amount) : 0n;
    return {
        ...common({ bill, business, payment }),
        role: 'BUSINESS',
        fingerprint: await fingerprintOf(tx, bill),
        customer,
        // What must have arrived for the latest proof to settle the bill.
        expected: undecided ? record.expectedOf(bill.amount ?? payment.amount, payment) : null,
        // The money came for a closed bill: hand over the item, or send it back.
        then: undecided && bill.closed ? [...(bill.kind === 'ORDER' ? ['HAND_OVER'] : []), 'REFUND'] : [],
        next: [
            ...(undecided && !bill.blocked && (bill.open || bill.closed) ? ['CONFIRM'] : []),
            ...(undecided ? ['PROBLEM'] : []),
            // Money that is owed back, or an entry about it that can still be put right.
            ...(['OWED', 'SENT'].includes(payment?.refundState) ? ['REFUND_SENT'] : []),
            ...(payment?.status !== REFUND && left === 0n && most > 0n ? ['GIVE_BACK'] : []),
        ],
        // The most that can still go back to the customer.
        canGiveBack: record.cedis(most),
        // Written down by the shop itself.
        direct: bill.direct ? { method: bill.direct.method, at: at(bill.direct.at) } : null,
        customerWord: undecided ? 'This is what the customer says. Check your own account before you confirm.' : null,
        attempts,
        askAzaman: askAzamanOf(bill, payment, now),
    };
}

/** { id, name } of those who answered. */
async function namesOf(tx, ids) {
    const asked = [...new Set(ids.filter(Boolean))];
    if (!asked.length) return new Map();
    const people = await tx.user.findMany({ where: { id: { in: asked } }, select: { id: true, username: true, displayName: true } });
    return new Map(people.map((person) => [person.id, { id: person.id, name: person.displayName || person.username }]));
}

/** Which side of the bill is this person on? The payer always reads as the payer. */
async function sideOf(tx, { user, actorFor }, { bill, business, payment }) {
    if (user === bill.payer) return { payer: true };
    const reviewer = await reviewerIn(tx, { actor: actorFor(business.id), business });
    if (!reviewer || !mayReview(reviewer, { rights: bill.rights, outlet: payment?.outlet ?? await outletOf(tx, bill) })) missing();
    return { payer: false, reviewer };
}

async function read(prisma, who, { kind, id, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await open(tx, { kind, id });
        const { payer } = await sideOf(tx, who, found);
        return { payment: payer ? await customerView(tx, found, now, { keep: true }) : await shopView(tx, found, now) };
    }, TX);
}

/** The same files, or the same transaction ID: a repeated request, not a new proof. */
const sameProof = (latest, hash, pictures) => (pictures.length
    ? pictures.length === latest.pictures.length && pictures.every((p, i) => p.sha256 === latest.pictures[i].sha256)
    : Boolean(hash) && latest.transactionHash === hash);

/**
 * The customer says they paid. `input` is what they typed or the phone read;
 * `files` the pictures, in order and already cleaned. Sending the same proof
 * again answers with what is there.
 */
async function sendProof(prisma, who, { kind, id, proof, input, files = [], now = Date.now() }) {
    const { version, revision = null, paidToOldDetails = false, late = false, ...details } = input;
    const pictures = files.map((file) => ({ image: record.seal({ mime: file.mimetype, bytes: file.buffer.toString('base64') }), sha256: file.sha256 }));
    if (details.paidAt && new Date(details.paidAt).getTime() > now + CLOCK_SKEW) {
        reject(400, 'TIME_IN_FUTURE', 'The time of the payment is still to come. Check it.');
    }
    return prisma.$transaction(async (tx) => {
        const found = await open(tx, { kind, id });
        const { bill, business, payment } = found;
        if (who.user !== bill.payer) missing();
        const latest = record.latestOf(payment);
        if (payment?.status === WAITING && latest.proof === proof && sameProof(latest, record.hashOf(business.id, details.transactionId), pictures)) {
            return { payment: await customerView(tx, found, now), repeated: true };
        }
        if (bill.paid || payment?.status === CONFIRMED) reject(409, 'ALREADY_PAID', 'This bill is already paid.');
        if (version !== (payment?.version ?? 0) || payment?.status === WAITING) stale();
        if (payment?.status === REFUND) reject(409, 'REFUND_OPEN', 'The business already owes this money back.');
        // Nobody is told to pay for a closed bill, so saying it is late is a choice of its own.
        const tooLate = late && mayBeLate(bill, payment, now);
        const why = tooLate ? null : refusal(bill, business, payment);
        if (why) reject(409, why.code, why.message);
        const due = record.dueOn(bill.amount, payment);
        if (due === '0.00') reject(409, 'NOTHING_OWED', 'The business received enough for this bill. It still has to confirm it.');

        const account = await accountOf(tx, business);
        const current = account !== null && account.revision === revision;
        if (!tooLate && !current && !(paidToOldDetails && await wasApproved(tx, business, revision))) {
            reject(409, 'DETAILS_CHANGED', 'The business changed its payment details. Do not pay to the earlier ones. If you already did, say so when you send your proof.');
        }
        const outlet = payment?.outlet ?? await outletOf(tx, bill);
        await issued(tx, { bill, business, outlet });
        await keepVersions(tx, business.id);
        const saved = await record.addAttempt(tx, {
            payment, bill, business, outlet, proof, details, due, revision: revision ?? await lastShown(tx, bill), paidToOldDetails: !tooLate && !current, test: business.isTesting,
            method: account?.details.channel ?? 'MOMO',
            pictures,
        });
        // The older pages could only confirm it as if the order were still there.
        if (kind === 'ORDER' && !tooLate) await writeReceipt(tx, bill, saved, pictures[0]?.image);
        await record.log(tx, { actor: who.user, action: tooLate ? 'LATE_PROOF_SENT' : 'PROOF_SENT', business: business.id, outlet, bill, amount: details.amount ?? null, reason: proof, revision });
        const next = { ...found, payment: saved };
        return { payment: await customerView(tx, next, now), told: { what: tooLate ? 'LATE' : 'PROOF', ...next } };
    }, TX);
}

function checkProblem({ reason, received, note }, expected) {
    const given = received ? record.pesewas(received) : null;
    if (reason === 'LESS' && !(given > 0n && given < expected)) reject(400, 'AMOUNT_NOT_LESS', 'Enter what arrived. It must be less than what was owed.');
    if (reason === 'MORE' && !(given > expected)) reject(400, 'AMOUNT_NOT_MORE', 'Enter what arrived. It must be more than what was owed.');
    if (['NOT_RECEIVED', 'OTHER'].includes(reason) && given !== null) reject(400, 'AMOUNT_NOT_NEEDED', 'An amount goes with "less" or "more".');
    if (reason === 'OTHER' && !note) reject(400, 'NOTE_NEEDED', 'Say what is wrong, so the customer can put it right.');
}

/** The shop's answer. A second CONFIRM of a paid bill answers with it and does nothing. */
async function review(prisma, who, { kind, id, input, name = null, ip = null, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await open(tx, { kind, id });
        const { adapter, business, payment } = found;
        let { bill } = found;
        const { payer, reviewer } = await sideOf(tx, who, found);
        if (payer) reject(403, 'OWN_PAYMENT', 'You cannot check your own payment. Ask someone else at the business.');
        if (!payment) reject(409, 'NO_PROOF', 'The customer has not sent proof of a payment yet.');
        if (payment.status === CONFIRMED && input.type === 'CONFIRM') return { payment: await shopView(tx, found, now), already: true };
        if (payment.status === REFUND) reject(409, 'REFUND_OPEN', 'You already said this money goes back to the customer.');
        if (payment.status === CONFIRMED || bill.paid) reject(409, 'ALREADY_PAID', 'This bill is already paid.');
        if (input.version !== payment.version) stale();
        const entry = { actor: who.user, business: business.id, outlet: payment.outlet, bill, employee: reviewer.employee };

        if (input.type === 'PROBLEM') {
            const { reason, received = null, note = null } = input;
            checkProblem({ reason, received, note }, record.pesewas(record.expectedOf(payment.amount, payment)));
            const saved = await record.decide(tx, payment, { status: PROBLEM, received, reason, note, reviewer: who.user });
            if (kind === 'ORDER' && !bill.closed) await writeReceipt(tx, bill, saved);
            await record.log(tx, { ...entry, action: 'PROBLEM', amount: received, reason });
            const next = { ...found, payment: saved };
            return { payment: await shopView(tx, next, now), told: { what: 'PROBLEM', ...next } };
        }

        if (bill.blocked) reject(409, bill.blocked.code, bill.blocked.message);
        let lost = [];
        if (bill.closed) {
            if (input.then === 'REFUND') {
                const saved = await record.owe(tx, payment, { received: input.received, reviewer: who.user, method: input.method ?? null });
                await record.log(tx, { ...entry, action: 'REFUND_OWED', amount: saved.refundAmount });
                const next = { ...found, payment: saved };
                return { payment: await shopView(tx, next, now), told: { what: 'REFUND_OWED', ...next } };
            }
            if (input.then !== 'HAND_OVER' || kind !== 'ORDER') {
                reject(409, 'BILL_CLOSED', kind === 'ORDER' ? 'This order was closed before the money came. Hand over the item if you have another, or send the money back.'
                    : 'This was closed before the money came. Send the money back.');
            }
            if (input.received !== record.expectedOf(bill.amount, payment)) reject(409, 'AMOUNT_DIFFERS', 'Hand it over only for the full amount. If another amount arrived, choose "less" or "more".');
            const taken = await bringBack(tx, bill);
            if (!taken) reject(409, 'NOTHING_LEFT', 'You have none left of this item. Send the money back.');
            lost = taken;
            bill = await adapter.load(tx, id, { lock: false });
        }
        if (!bill.open) reject(409, 'BILL_CLOSED', 'This bill was closed, so it cannot be marked as paid.');
        if (bill.amount !== payment.amount) reject(409, 'BILL_CHANGED', 'The amount of this bill changed after the proof was sent. Tell the customer what is wrong.');
        const expected = record.expectedOf(bill.amount, payment);
        if (input.received !== expected) {
            reject(409, 'AMOUNT_DIFFERS', `This confirms that GH₵ ${expected} arrived. If another amount arrived, choose "less" or "more".`);
        }
        const saved = await record.decide(tx, payment, { status: CONFIRMED, received: expected, reviewer: who.user, method: input.method ?? null });
        const { method } = record.latestOf(saved);
        await adapter.confirm(tx, bill, { method, actor: { id: who.user, name, ip }, now: new Date(now), test: business.isTesting });
        if (kind === 'ORDER') await writeReceipt(tx, bill, saved);
        await record.log(tx, { ...entry, action: 'CONFIRMED', amount: bill.amount, reason: method });
        const next = { ...found, bill: { ...bill, paid: true, open: false, closed: null }, payment: saved };
        return { payment: await shopView(tx, next, now), told: { what: 'CONFIRMED', ...next, lost } };
    }, TX);
}

/** The customer reminds the shop, at most twice for one proof. */
async function nudge(prisma, who, { kind, id, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const found = await open(tx, { kind, id });
        const { bill, business, payment } = found;
        if (who.user !== bill.payer) missing();
        const may = bill.paid ? null : nudgeOf(payment, now);
        if (!may) reject(409, 'NOT_WAITING', 'The business has nothing to check for this bill.');
        if (may.left === 0) reject(409, 'NUDGE_LIMIT', 'You have reminded the business twice. Ask Azaman if it still does not answer.');
        if (!may.canNow) reject(409, 'NUDGE_TOO_SOON', 'Give the business a little more time before you remind it.');
        await tx.$executeRaw`UPDATE "OutsidePaymentAttempt" SET nudges=nudges+1,"nudgedAt"=${new Date(now)} WHERE id=${record.latestOf(payment).id}`;
        await record.log(tx, { actor: who.user, action: 'NUDGED', business: business.id, outlet: payment.outlet, bill });
        const next = { ...found, payment: await record.find(tx, kind, id) };
        return { payment: await customerView(tx, next, now), told: { what: 'NUDGE', ...next } };
    }, TX);
}

/** One picture of a proof, for the payer and for those who review it. */
async function picture(prisma, who, { kind, id, number, position }) {
    return prisma.$transaction(async (tx) => {
        const found = await open(tx, { kind, id });
        await sideOf(tx, who, found);
        const attempt = found.payment?.attempts.find((a) => a.number === number);
        const [row] = attempt ? await tx.$queryRaw`SELECT image FROM "OutsidePaymentPicture" WHERE "attemptId"=${attempt.id} AND number=${position}::int` : [];
        if (!row?.image) reject(404, 'NO_PICTURE', 'There is no picture with this proof.');
        const { mime, bytes } = record.read(row.image);
        return { mime, bytes: Buffer.from(bytes, 'base64') };
    }, TX);
}

/** The same for Azaman's operators, whoever the bill belongs to. */
async function historyForAzaman(prisma, { kind, id }) {
    return prisma.$transaction(async (tx) => {
        const bill = KINDS[kind] ? await KINDS[kind].load(tx, id, { lock: false }) : null;
        if (!bill) missing();
        return { kind, id, reference: bill.reference, ...await historyOf(tx, bill) };
    }, TX);
}

/** Who did what to this payment, for the shop. */
async function history(prisma, who, { kind, id }) {
    return prisma.$transaction(async (tx) => {
        const found = await open(tx, { kind, id });
        if ((await sideOf(tx, who, found)).payer) missing();
        return historyOf(tx, found.bill);
    }, TX);
}

/** One page of payments, each read as `make` shows it. */
async function pageOf(tx, rows, make) {
    const payments = [];
    for (const row of rows.slice(0, PAGE)) {
        const bill = await KINDS[row.kind].load(tx, row.billId, { lock: false });
        if (bill) payments.push(await make({ bill, payment: await record.find(tx, row.kind, row.billId) }));
    }
    return { payments, more: rows.length > PAGE };
}

/** Is it the bill of a hotel room, and not of a table? The desk settles it, not the floor. */
const OF_ROOM = Prisma.sql`EXISTS (SELECT 1 FROM "DineInTab" t WHERE t."reservationId" IS NOT NULL AND t.id=CASE WHEN p.kind='TABLE' THEN p."billId"
    ELSE (SELECT b."subjectId" FROM "SharedBillShare" s JOIN "SharedBill" b ON b.id=s."billId" WHERE s.id=p."billId") END)`;
const IS_TABLE = Prisma.sql`p.kind IN ('TABLE','TABLE_SHARE')`;
// What lets staff see payments they were not named for by branch: the same rights
// each bill asks for (./kinds).
const SEEN_WITH = Object.freeze([
    [['invoices.manage'], Prisma.sql`p.kind='INVOICE'`],
    [['orders.manage'], Prisma.sql`(${IS_TABLE} AND NOT ${OF_ROOM})`],
    [['hotel.folio.settle'], Prisma.sql`(${IS_TABLE} AND ${OF_ROOM})`],
    [['reservations.manage'], Prisma.sql`p.kind='STAY'`],
    [['transit.counter.sell', 'transit.trips.manage'], Prisma.sql`p.kind='SEAT'`],
]);

/** The business, and which of its payments this person may see. Nobody sees their own as the shop. */
async function shopSide(tx, who, businessId) {
    const business = await tx.businessProfile.findUnique({ where: { id: businessId }, select: BUSINESS });
    const reviewer = business && await reviewerIn(tx, { actor: who.actorFor(business.id), business });
    if (!reviewer) missing();
    const outlets = reviewer.grants.map((grant) => grant.outlet);
    const may = SEEN_WITH.filter(([rights]) => mayReview({ ...reviewer, grants: [] }, { rights, outlet: null })).map(([, kinds]) => kinds);
    if (outlets.length) may.push(Prisma.sql`p.outlet=ANY(${outlets}::text[])`);
    if (reviewer.owner) may.push(Prisma.sql`true`);
    if (!may.length) missing();
    return { business, visible: Prisma.sql`p.business=${businessId} AND p.payer<>${who.user}::int AND (${Prisma.join(may, ' OR ')})` };
}

/** What waits for the shop: proofs to answer, and money it still has to send back. */
async function countOf(tx, visible) {
    const [counts] = await tx.$queryRaw`SELECT COUNT(*) FILTER (WHERE p.status='WAITING')::int AS waiting,
        COUNT(*) FILTER (WHERE p."refundState"='OWED')::int AS "refundsOwed" FROM "OutsidePayment" p WHERE ${visible}`;
    return counts;
}

const countsFor = (prisma, who, { businessId }) => prisma.$transaction(async (tx) => ({ counts: await countOf(tx, (await shopSide(tx, who, businessId)).visible) }), TX);

const SHOWN = Object.freeze({
    ANSWERED: Prisma.sql`p.status<>'WAITING'`,
    // Money going back, whether it came too late or had been confirmed.
    REFUND: Prisma.sql`(p.status='REFUND' OR p."refundState" IS NOT NULL)`,
});

/**
 * The shop's payments: those that wait first, the longest waiting at the top.
 * `newest` puts what happened last on top instead. `bills` are the ones a page of
 * the shop has on screen: { kind, ids }.
 */
async function forBusiness(prisma, who, { businessId, status = null, bills = null, newest = false, page = 0, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const { business, visible } = await shopSide(tx, who, businessId);
        // Proofs sent through the older routes before this path existed.
        const older = await tx.$queryRaw`SELECT r."orderId" AS id FROM "ShopReceipt" r WHERE r.business=${businessId} AND r.version=2 AND r.payload IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM "OutsidePayment" p WHERE p.kind='ORDER' AND p."billId"=r."orderId") ORDER BY r."orderId" LIMIT 50`;
        for (const order of older) {
            await tx.$queryRaw`SELECT id FROM "BusinessOrder" WHERE id=${order.id} FOR UPDATE`;
            await followReceipt(tx, order.id);
        }
        const asked = bills ? Prisma.sql`p.kind=${bills.kind} AND p."billId"=ANY(${bills.ids}::text[])` : Prisma.sql`true`;
        const chosen = !status ? asked : Prisma.sql`${asked} AND ${SHOWN[status] ?? Prisma.sql`p.status=${status}`}`;
        const order = newest ? Prisma.sql`p."updatedAt" DESC,p.id`
            : Prisma.sql`(p.status='WAITING') DESC,CASE WHEN p.status='WAITING' THEN p."updatedAt" END ASC,p."updatedAt" DESC,p.id`;
        const rows = await tx.$queryRaw`SELECT p.kind,p."billId" FROM "OutsidePayment" p WHERE ${visible} AND ${chosen}
            ORDER BY ${order} LIMIT ${PAGE + 1}::int OFFSET ${page * PAGE}::int`;
        const found = await pageOf(tx, rows, ({ bill, payment }) => shopView(tx, { bill, business, payment }, now, { latestOnly: true }));
        return { ...found, counts: await countOf(tx, visible) };
    }, TX);
}

/** The customer's own payments, newest first. */
async function mine(prisma, who, { page = 0, now = Date.now() }) {
    return prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw`SELECT p.kind,p."billId" FROM "OutsidePayment" p WHERE p.payer=${who.user}::int
            ORDER BY p."updatedAt" DESC,p.id LIMIT ${PAGE + 1}::int OFFSET ${page * PAGE}::int`;
        return pageOf(tx, rows, async ({ bill, payment }) => {
            const business = await tx.businessProfile.findUnique({ where: { id: bill.businessId }, select: BUSINESS });
            return customerView(tx, { bill, business, payment }, now);
        });
    }, TX);
}

/** After the commit: notices, and the live events old and new apps listen to. */
async function announce(app, { what, adapter, bill, business, payment, lost = [] }) {
    await tellThoseWhoLost(app, lost);
    if (what === 'CONFIRMED') {
        adapter.changed(app, bill, business);
        const tabId = bill.kind === 'TABLE' ? bill.id
            : bill.kind === 'TABLE_SHARE' && bill.settled?.fullyPaid ? bill.tab.id : null;
        if (tabId) await require('../ownerActivity').activity(app?.get?.('prisma'), 'dineInTab', tabId, app);
    }
    await tell(app, { what, bill, business, payment, state: stateOf(bill, payment) });
}

module.exports = {
    KIND_NAMES, DETAIL_FIELDS, MAX_ATTEMPTS, NUDGE_AFTER, ASK_AZAMAN_AFTER, TEST_NOTICE, TEST_DETAILS,
    REFUND_LONG_AFTER, TX, open, sideOf, customerView, shopView, stale, missing,
    historyForAzaman, read, sendProof, review, nudge, picture, history, forBusiness, countsFor, mine, announce,
};
