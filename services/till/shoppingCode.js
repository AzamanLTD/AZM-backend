'use strict';

// =============================================================================
// The code a person shows at a till, on their own phone, so that what is rung
// up appears there (docs/till-on-the-phone.md).
//
// Only somebody holding the phone can show it, so showing it is their yes to
// that one basket. It is good for five minutes and for one basket, and a new
// one ends the one before. The database keeps keyed digests: a read of the
// table gives nobody a code to use.
//
// Six digits are typed when the camera does not work. They are few enough to
// guess, so wrong ones are counted for the cashier and for the business before
// they are compared (AttemptLimitStore: one statement, on any number of servers).
// A right guess would show a stranger a basket, and nothing about the person but
// their first name and picture.
// =============================================================================

const crypto = require('crypto');
const { AttemptLimitStore } = require('../attemptLimitStore');
const { isAdminUser } = require('../../middleware/adminAccess');
const { adminDoorClosed } = require('../signIn/door');
const { PosOrderError, tillOpenedByOwner } = require('../businessOS/posOrderService');

const CODE_MS = 5 * 60 * 1000;
const WRONG_WINDOW_MS = 10 * 60 * 1000;
const WRONG_BY_CASHIER = 10;
const WRONG_BY_BUSINESS = 40;
const QR_PREFIX = 'azaman://shop/';
const ID_PREFIX = 'azaman://id/';
const TRIES = 5;

const fail = (status, code, message) => { throw new PosOrderError(message, code, status); };

function secret() {
    const value = process.env.PICKUP_CODE_SECRET || process.env.JWT_SECRET;
    if (!value) fail(503, 'SHOPPING_CODE_UNAVAILABLE', 'Shopping codes are not available right now.');
    return value;
}
const digest = (kind, value) => crypto.createHmac('sha256', secret()).update(`shopping-${kind}:${value}`).digest('hex');

/** A new code for this person; the one before stops working. { code, qr, expiresAt } */
async function newShoppingCode(prisma, userId) {
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + CODE_MS);
    for (let attempt = 1; ; attempt += 1) {
        const code = String(crypto.randomInt(10 ** 6)).padStart(6, '0');
        const fresh = { codeHash: digest('code', code), tokenHash: digest('token', token), expiresAt, usedAt: null, basketId: null, createdAt: new Date() };
        // Digits nobody can use any more are free again.
        await prisma.shoppingCode.deleteMany({ where: { codeHash: fresh.codeHash, expiresAt: { lt: new Date() } } });
        try {
            await prisma.shoppingCode.upsert({ where: { userId }, create: { userId, ...fresh }, update: fresh });
            return { code, qr: `${QR_PREFIX}${token}`, expiresAt };
        } catch (err) {
            if (err?.code !== 'P2002' || attempt === TRIES) throw err;
        }
    }
}

/**
 * Is there a till this person could show a code at? While the till is closed, only
 * at a testing business, so only the people of one and Azaman's own team are
 * offered it. Showing the code opens nothing: the till decides.
 */
async function codesFor(prisma, user) {
    if (await tillOpenedByOwner(prisma) || isAdminUser(user) || adminDoorClosed(user)) return true;
    return await prisma.businessProfile.count({
        where: { isTesting: true, OR: [{ userId: user.id }, { employees: { some: { userId: user.id, status: 'ACTIVE' } } }] },
    }) > 0;
}

/**
 * What was typed or scanned into the till's one field.
 * { kind: 'code' | 'token' | 'number', value }, or null when it is none of them.
 */
function readShown(raw) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (/^\d{3}\s?\d{3}$/.test(text)) return { kind: 'code', value: text.replace(/\s/g, '') };
    if (/^\d{4}$/.test(text)) return { kind: 'nearby', value: text };
    if (text.startsWith(QR_PREFIX) && /^[\w-]{32}$/.test(text.slice(QR_PREFIX.length))) return { kind: 'token', value: text.slice(QR_PREFIX.length) };
    const number = (text.toLowerCase().startsWith(ID_PREFIX) ? text.slice(ID_PREFIX.length) : text).toUpperCase();
    if (/^AZM-?\d{9}$/.test(number)) return { kind: 'number', value: number.replace(/^AZM-?/, 'AZM-') };
    return null;
}

const digestOf = ({ kind, value }) => (kind === 'code' ? { codeHash: digest('code', value) } : { tokenHash: digest('token', value) });

/**
 * Counts this try before the code is compared, then runs `compare`. A right one
 * gives its own try back and no more, so nobody clears their wrong ones by using
 * a code of their own.
 */
async function countingWrongOnes(prisma, { businessProfileId, cashierId }, compare) {
    const store = new AttemptLimitStore(prisma);
    const budgets = [[`till-code:user:${cashierId}`, WRONG_BY_CASHIER], [`till-code:biz:${businessProfileId}`, WRONG_BY_BUSINESS]];
    for (const [key, most] of budgets) {
        if (await store.count(key, WRONG_WINDOW_MS) > most) fail(429, 'TOO_MANY_CODES', 'Too many wrong codes. Wait ten minutes, or sell without a code.');
    }
    const found = await compare();
    for (const [key] of budgets) await store.giveBack(key);
    return found;
}

module.exports = { newShoppingCode, codesFor, readShown, digestOf, countingWrongOnes, CODE_MS, WRONG_BY_CASHIER, WRONG_BY_BUSINESS };
