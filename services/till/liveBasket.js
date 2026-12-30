'use strict';

// =============================================================================
// The basket on the customer's phone while a till rings it up
// (docs/till-on-the-phone.md).
//
//   connect     the cashier scans or types the customer's shopping code: LIVE at
//               once. An Azaman number is public, so it only asks: ASKING, until
//               the person says yes on their own phone.
//   change      the till sends the items, never a price. The server prices them
//               as it will price the sale, and both screens show that.
//   letGo       the cashier takes the customer off.
//   notMine     the customer does. It counts at once, also in the middle of a sale.
//   settle      inside the sale's own transaction: the receipt goes to the customer
//               who is on the basket at that moment, or to nobody.
//
// It is never a sale and moves no money or stock. Whatever goes wrong with it,
// the till sells as to anybody. A basket belongs to one business and one cashier;
// for everybody else it does not exist.
//
// Nothing here tells a till whether an Azaman number belongs to somebody, and the
// person's phone is told only which shop is asking until they have said yes.
// =============================================================================

const { PosOrderService, PosOrderError } = require('../businessOS/posOrderService');
const { emitUser, EVENTS } = require('../../src/sockets/liveChannels');
const { AttemptLimitStore } = require('../attemptLimitStore');
const { tellPerson } = require('../tellBusiness');
const { readShown, digestOf, countingWrongOnes } = require('./shoppingCode');
const nearby = require('./nearby');
const { testingTag } = require('../testingBusiness');

const LIVE_MS = 30 * 60 * 1000;
const ASK_MS = 3 * 60 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const ASKS_BY_CASHIER = 20;
const ASKS_OF_PERSON = 3;
const ASK_WINDOW_MS = 10 * 60 * 1000;
const CHANGE_TRIES = 5;

const OPEN = Object.freeze(['ASKING', 'LIVE']);
const fail = (status, code, message, details = null) => { throw new PosOrderError(message, code, status, details); };
const later = (ms) => new Date(Date.now() + ms);

/** The state a person is told: an open basket whose time is up is closed. */
const stateOf = (row) => (OPEN.includes(row.status) && row.expiresAt <= new Date()
    ? { status: 'CLOSED', closedBy: 'TIME' } : { status: row.status, closedBy: row.closedBy });

const PERSON = Object.freeze({ id: true, username: true, displayName: true, profilePictureUrl: true });
/** What a shop sees of a customer: a first name and a picture. Never a number, an email or a phone. */
const shownToShop = (person) => (person
    ? { name: (person.displayName || person.username || '').trim().split(/\s+/)[0] || null, pictureUrl: person.profilePictureUrl || null } : null);

const EMPTY = Object.freeze({ lines: [], takenOff: [], subtotalGhs: null, taxLines: [], taxGhs: null, totalGhs: null });
// The key of a taken-off line is for the next comparison, not for a screen.
const contents = (basket) => (basket ? { ...basket, takenOff: basket.takenOff.map(({ name, quantity }) => ({ name, quantity })) } : EMPTY);

/** For the till. The person is shown only from their yes on, and no longer once they are off it. */
async function forTill(prisma, row) {
    const state = stateOf(row);
    const known = row.customerId !== null && ['LIVE', 'DONE'].includes(state.status);
    return {
        id: row.id, ...state, revision: row.revision, connectedBy: row.connectedBy, locationId: row.locationId,
        customer: known ? shownToShop(await prisma.user.findUnique({ where: { id: row.customerId }, select: PERSON })) : null,
        ...contents(row.basket), orderId: row.orderId, expiresAt: row.expiresAt,
    };
}

const SHOP = Object.freeze({ id: true, businessName: true, logoUrl: true, category: true, isTesting: true });
const shopShown = (shop) => (shop ? { id: shop.id, name: shop.businessName, logoUrl: shop.logoUrl || null, category: shop.category, ...testingTag(shop) } : null);

/** For the customer. While they are only asked, nothing of the basket is said: it may not be theirs. */
async function forCustomer(prisma, row) {
    const state = stateOf(row);
    const [shop, place] = await Promise.all([
        prisma.businessProfile.findUnique({ where: { id: row.businessProfileId }, select: SHOP }),
        row.locationId ? prisma.businessLocation.findUnique({ where: { id: row.locationId }, select: { label: true } }) : null,
    ]);
    const theirs = ['LIVE', 'DONE'].includes(state.status);
    return {
        id: row.id, ...state, revision: row.revision, connectedBy: row.connectedBy, shop: shopShown(shop), locationId: row.locationId, branch: place?.label || null,
        ...contents(theirs ? row.basket : null), orderId: row.orderId, expiresAt: row.expiresAt, updatedAt: row.updatedAt,
    };
}

async function showCustomer(prisma, row) {
    if (row.customerId !== null) emitUser(row.customerId, EVENTS.TILL_BASKET_CHANGED, { basket: await forCustomer(prisma, row) });
}
async function showTill(prisma, row) {
    emitUser(row.cashierId, EVENTS.TILL_CUSTOMER_CHANGED, { basket: await forTill(prisma, row) });
}

/** Old baskets are nobody's record: the sale and its receipt are. */
const clearOld = (prisma) => prisma.tillBasket.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - KEEP_MS) } } });

async function useCode(tx, { businessProfileId, cashierId, locationId, shown }) {
    const [[column, value]] = Object.entries(digestOf(shown));
    const known = await tx.shoppingCode.findUnique({ where: { [column]: value }, select: { userId: true } });
    // One till at a time reads and uses a code.
    const [code] = known ? await tx.$queryRaw`
        SELECT "userId", "codeHash", "tokenHash", "expiresAt", "usedAt", "basketId" FROM "ShoppingCode" WHERE "userId" = ${known.userId} FOR UPDATE` : [];
    if (!code || code[column] !== value || code.expiresAt <= new Date()) fail(404, 'CODE_NOT_FOUND', 'This code does not work. Ask the customer to show a new one.');
    if (code.usedAt) {
        // The same till again, because the first answer got lost on the way.
        const mine = code.basketId && await tx.tillBasket.findFirst({ where: { id: code.basketId, businessProfileId, cashierId } });
        if (mine && stateOf(mine).status === 'LIVE') return mine;
        fail(409, 'CODE_USED', 'This code was used already. Ask the customer to show a new one.');
    }
    if (code.userId === cashierId) fail(403, 'OWN_ACCOUNT', 'You cannot ring up your own shopping on your own account.');
    const row = await tx.tillBasket.create({
        data: { businessProfileId, locationId, cashierId, customerId: code.userId, connectedBy: 'CODE', status: 'LIVE', expiresAt: later(LIVE_MS) },
    });
    await tx.shoppingCode.update({ where: { userId: code.userId }, data: { usedAt: new Date(), basketId: row.id } });
    return row;
}

/** The answer is the same whether or not somebody has this number. */
async function askByNumber(app, prisma, { businessProfileId, cashierId, locationId, number, digits, authority }) {
    const store = new AttemptLimitStore(prisma);
    if (await store.count(`till-ask:user:${cashierId}`, ASK_WINDOW_MS) > ASKS_BY_CASHIER) {
        fail(429, 'TOO_MANY_ASKS', 'Too many numbers were tried. Ask the customer to show their shopping code.');
    }
    if (digits) {
        const row = await nearby.claim(prisma, { businessProfileId, cashierId, locationId, digits, authority,
            askMs: ASK_MS, windowMs: ASK_WINDOW_MS, maxAsks: ASKS_OF_PERSON });
        await store.giveBack(`till-ask:user:${cashierId}`).catch(() => {});
        await notifyAsked(app, prisma, row);
        return row;
    }
    const person = await prisma.user.findFirst({ where: { azamanId: number, isDeleted: false }, select: { id: true } });
    if (person?.id === cashierId) fail(403, 'OWN_ACCOUNT', 'You cannot ring up your own shopping on your own account.');
    const asked = Boolean(person) && await store.count(`till-ask:${businessProfileId}:${person.id}`, ASK_WINDOW_MS) <= ASKS_OF_PERSON;
    const row = await prisma.tillBasket.create({
        data: { businessProfileId, locationId, cashierId, customerId: asked ? person.id : null, connectedBy: 'ASKED', status: 'ASKING', expiresAt: later(ASK_MS) },
    });
    if (asked) await notifyAsked(app, prisma, row);
    return row;
}

async function notifyAsked(app, prisma, row) {
    const shop = await prisma.businessProfile.findUnique({ where: { id: row.businessProfileId }, select: { businessName: true } });
    await tellPerson(app, {
        userId: row.customerId, title: `${shop.businessName} wants to show you your basket`, body: 'Are you at their till now? Open to say yes.',
        payload: { route: '/till-basket', action: 'OPEN_TILL_BASKET', type: 'TILL_BASKET', side: 'CUSTOMER', basketId: row.id },
    });
}

async function nearbyPreference(prisma, userId, sessionId, enabled) {
    const result = await nearby.preference(prisma, userId, sessionId, enabled);
    if (result.closed) {
        await showCustomer(prisma, result.closed);
        await showTill(prisma, result.closed);
    }
    return { nearby: result.nearby };
}

/** The basket, for the till. `code`: six digits, the scanned QR, or an Azaman number. */
async function connect(app, { businessProfileId, cashierId, code, locationId = null, authority }) {
    const prisma = app.get('prisma');
    const shown = readShown(code);
    if (!shown) fail(400, 'CODE_NOT_READ', 'Scan the customer\'s code, or type its six digits.');
    if (shown.kind === 'nearby' && (typeof locationId !== 'string' || !locationId.trim())) {
        fail(400, 'BRANCH_REQUIRED', 'Choose the branch first.');
    }
    if (locationId !== null && !await prisma.businessLocation.findFirst({ where: { id: String(locationId), businessProfileId, isActive: true }, select: { id: true } })) {
        fail(400, 'BRANCH_NOT_FOUND', 'This branch is not one of yours, or it is closed.');
    }
    await clearOld(prisma);
    const at = { businessProfileId, cashierId, locationId };
    const row = ['number', 'nearby'].includes(shown.kind)
        ? await askByNumber(app, prisma, { ...at, number: shown.value, digits: shown.kind === 'nearby' ? shown.value : null, authority })
        : await countingWrongOnes(prisma, at, () => prisma.$transaction((tx) => useCode(tx, { ...at, shown })));
    await showCustomer(prisma, row);
    return forTill(prisma, row);
}

async function ofTill(prisma, { basketId, businessProfileId, cashierId }) {
    const row = await prisma.tillBasket.findFirst({ where: { id: String(basketId), businessProfileId, cashierId } });
    if (!row) fail(404, 'BASKET_NOT_FOUND', 'This basket is not open any more.');
    return row;
}

async function ofCustomer(prisma, { basketId, userId }) {
    const row = await prisma.tillBasket.findFirst({ where: { id: String(basketId), customerId: userId } });
    if (!row) fail(404, 'BASKET_NOT_FOUND', 'This basket is not open any more.');
    return row;
}

const lineKey = ({ productId, variants, note }) => JSON.stringify([
    productId, variants ? Object.entries(variants).sort(([a], [b]) => (a < b ? -1 : 1)) : null, note || null,
]);
function unitsByLine(lines) {
    const all = new Map();
    for (const line of lines) all.set(lineKey(line), { name: line.name, quantity: line.quantity + (all.get(lineKey(line))?.quantity || 0) });
    return all;
}

/** What was taken off since the customer is watching, less what came back. */
function takenOff(before, lines) {
    const now = unitsByLine(lines);
    const was = unitsByLine(before?.lines || []);
    const off = new Map((before?.takenOff || []).map((one) => [one.key, one]));
    for (const key of new Set([...was.keys(), ...now.keys()])) {
        const less = (was.get(key)?.quantity || 0) - (now.get(key)?.quantity || 0);
        const units = (off.get(key)?.quantity || 0) + less;
        if (units <= 0) off.delete(key);
        else if (less > 0 || off.has(key)) off.set(key, { key, name: (was.get(key) || now.get(key)).name, quantity: units });
    }
    return [...off.values()];
}

/**
 * The whole basket as it stands on the till now. `change` is the till's own count
 * and goes up by at least one each time: a message that arrives after a newer one
 * changes nothing and is answered with what is there.
 */
async function change(prisma, { basketId, businessProfileId, cashierId, items, change: number }) {
    if (!Number.isInteger(number) || number < 1 || number > 2_000_000_000) fail(400, 'CHANGE_REQUIRED', 'Say which change this is.');
    const at = { basketId, businessProfileId, cashierId };
    let row = await ofTill(prisma, at);
    const wanted = () => OPEN.includes(stateOf(row).status) && number > row.revision;
    const priced = wanted() ? await new PosOrderService(prisma).quote({ businessProfileId, items, locationId: row.locationId }) : null;
    for (let attempt = 1; ; attempt += 1) {
        const { status } = stateOf(row);
        if (!OPEN.includes(status)) fail(409, 'BASKET_CLOSED', 'The customer is not on this basket any more.', { basket: await forTill(prisma, row) });
        if (!wanted()) return { stale: true, basket: await forTill(prisma, row) };
        const { count } = await prisma.tillBasket.updateMany({
            where: { id: row.id, status: row.status, revision: row.revision },
            data: { revision: number, basket: { ...priced, takenOff: takenOff(row.basket, priced.lines) }, ...(status === 'LIVE' ? { expiresAt: later(LIVE_MS) } : {}) },
        });
        row = await ofTill(prisma, at);
        if (count) break;
        if (attempt === CHANGE_TRIES) fail(409, 'TRY_AGAIN', 'The basket is changing. Try again.');
    }
    if (row.status === 'LIVE') await showCustomer(prisma, row);
    return { stale: false, basket: await forTill(prisma, row) };
}

/** Closes it unless the sale was quicker; the sale's own lock on the row decides. */
async function close(prisma, row, closedBy) {
    await prisma.tillBasket.updateMany({ where: { id: row.id, status: { in: [...OPEN] } }, data: { status: 'CLOSED', closedBy } });
    return prisma.tillBasket.findUnique({ where: { id: row.id } });
}

async function letGo(prisma, at) {
    const row = await close(prisma, await ofTill(prisma, at), 'SHOP');
    await showCustomer(prisma, row);
    return forTill(prisma, row);
}

async function sayYes(prisma, at) {
    const asked = await ofCustomer(prisma, at);
    if (asked.connectedBy === 'PRESENCE' && stateOf(asked).status === 'ASKING') {
        await nearby.approve(prisma, asked, later(LIVE_MS));
    } else if (asked.connectedBy !== 'PRESENCE') {
        await prisma.tillBasket.updateMany({ where: { id: asked.id, status: 'ASKING', expiresAt: { gt: new Date() } }, data: { status: 'LIVE', expiresAt: later(LIVE_MS) } });
    }
    const row = await ofCustomer(prisma, at);
    if (stateOf(row).status === 'CLOSED') fail(409, 'BASKET_CLOSED', 'The shop is not waiting for you any more.', { basket: await forCustomer(prisma, row) });
    await showTill(prisma, row);
    await showCustomer(prisma, row);
    return forCustomer(prisma, row);
}

async function notMine(prisma, at) {
    const row = await close(prisma, await ofCustomer(prisma, at), 'CUSTOMER');
    if (row.status === 'DONE') fail(409, 'BASKET_DONE', 'This was paid a moment ago. You can take the receipt off your account.', { basket: await forCustomer(prisma, row) });
    await showTill(prisma, row);
    // Their other phone lets go too.
    await showCustomer(prisma, row);
    return forCustomer(prisma, row);
}

/** What is happening now, newest first. */
async function openForCustomer(prisma, userId) {
    const rows = await prisma.tillBasket.findMany({
        where: { customerId: userId, status: { in: [...OPEN] }, expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, take: 10,
    });
    return Promise.all(rows.map((row) => forCustomer(prisma, row)));
}

/**
 * Inside the sale's transaction, after its order was written. The row is locked,
 * so "Not mine" comes either before it or after it. Returns { customerId, keptBy }
 * when the receipt is theirs, and null when the sale is nobody's.
 */
async function settle(tx, { basketId, businessProfileId, cashierId, orderId, locationId }) {
    if (typeof basketId !== 'string' || !basketId) return null;
    const [row] = await tx.$queryRaw`
        SELECT "id", "locationId", "customerId", "connectedBy", "status", "expiresAt", "closedBy" FROM "TillBasket"
         WHERE "id" = ${basketId} AND "businessProfileId" = ${businessProfileId} AND "cashierId" = ${cashierId} FOR UPDATE`;
    if (!row) return null;
    if ((row.connectedBy === 'PRESENCE' || row.locationId != null) && row.locationId !== locationId) {
        fail(409, 'WRONG_BRANCH', 'Return to the branch where this basket was opened.');
    }
    if (stateOf(row).status === 'LIVE' && row.customerId !== null) {
        await tx.tillBasket.update({ where: { id: row.id }, data: { status: 'DONE', orderId } });
        return { customerId: row.customerId, keptBy: row.connectedBy === 'PRESENCE' ? 'ASKED' : row.connectedBy };
    }
    // Asked and not answered: the sale is made, so there is nothing left to say yes to.
    if (OPEN.includes(row.status)) await tx.tillBasket.update({ where: { id: row.id }, data: { status: 'CLOSED', closedBy: 'SHOP' } });
    return null;
}

/** After the sale committed: the customer's page turns into the receipt. */
async function announceSale(app, { basketId, orderId }) {
    const prisma = app.get('prisma');
    const row = await prisma.tillBasket.findUnique({ where: { id: String(basketId) } });
    if (!row) return;
    await showCustomer(prisma, row);
    if (row.status !== 'DONE' || row.orderId !== orderId) return;
    const shop = await prisma.businessProfile.findUnique({ where: { id: row.businessProfileId }, select: { businessName: true } });
    await tellPerson(app, {
        userId: row.customerId, title: `Your receipt from ${shop.businessName}`, body: 'It is kept under your bills.',
        payload: { route: '/till-receipt', action: 'OPEN_TILL_RECEIPT', type: 'TILL_RECEIPT', side: 'CUSTOMER', orderId },
    });
}

const show = async (prisma, at) => forTill(prisma, await ofTill(prisma, at));
const showTo = async (prisma, at) => forCustomer(prisma, await ofCustomer(prisma, at));

module.exports = {
    nearbyPreference, connect, change, letGo, show, sayYes, notMine, showTo, openForCustomer, settle, announceSale,
    shownToShop, shopShown, PERSON, SHOP, LIVE_MS, ASK_MS, ASKS_OF_PERSON,
};
