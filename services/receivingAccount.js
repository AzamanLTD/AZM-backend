'use strict';

// =============================================================================
// The account customers pay a business into, with its name looked up.
//
//   checkAccount   the owner gives a network (or bank) and a number; Moolre
//                  says whose it is (services/moolreNameLookup). The answer
//                  carries the name, how it compares with the business and its
//                  owner, and a sealed token. Nothing is saved.
//   saveAccount    takes that token back. The name is only ever read from it.
//
// How the name compares (`match`):
//   BUSINESS   the business's own name
//   OWNER      the owner's name on their checked ID
//   DIFFERENT  somebody else's. Normal for a small shop, so the owner is asked
//              once and may go on.
//   UNCHECKED  nobody could say: the service is off or down, a bank's answer
//              was unclear, or the tries for today are used up.
//
// What goes live at once: the name of a business Azaman verified, or of an
// owner Azaman verified. Anything else waits for Azaman, and the approved
// account stays in use until then.
//
// NOT A PHONE BOOK. Only the owner may ask, for their own business, a few times
// a day per person and per business. The tries are counted in PostgreSQL, so
// they hold when Redis is down; if they cannot be counted nothing is asked.
// =============================================================================

const { createHmac, randomUUID } = require('node:crypto');
const cipher = require('./crypto/fieldCipher');
const logger = require('../src/config/logger');
const { reject, seal, read } = require('./externalPaymentStore');
const { AttemptLimitStore } = require('./attemptLimitStore');
const { MoolreNameLookup, NameLookupUnavailable } = require('./moolreNameLookup');
const { sameName } = require('./accountNameMatch');
const { keepVersions } = require('./outsidePayments/accounts');

const TOKEN_MS = 15 * 60 * 1000;
const KEPT_MS = 10 * 60 * 1000;
const KEPT_MOST = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const TRIES = Object.freeze({ person: 6, business: 6 });
const NETWORKS = Object.freeze({ MTN: 'MTN MoMo', TELECEL: 'Telecel Cash', AT: 'AT Money' });
const NOT_CHECKED = 'Name not checked';

const mask = (number) => `••••${String(number).slice(-4)}`;

let shared = null;
/** One lookup per process, so the bank list is kept. */
const lookupOf = (app) => app?.get?.('moolreNameLookup') || (shared ??= new MoolreNameLookup());

const kept = new Map();
const keptKey = (parts) => createHmac('sha256', process.env.ENCRYPTION_KEY || 'local').update(parts.join('|')).digest('hex');

/** 0XXXXXXXXX, or null when it is not a Ghana mobile number. */
function mobileNumber(input) {
    let digits = String(input ?? '').replace(/[\s()+-]/g, '');
    if (/^233\d{9}$/.test(digits)) digits = `0${digits.slice(3)}`;
    return /^0[235]\d{8}$/.test(digits) ? digits : null;
}

async function target(lookup, { channel, network, bankCode, accountNumber }) {
    if (channel === 'MOMO') {
        const number = mobileNumber(accountNumber);
        if (!number) reject(400, 'NUMBER_INVALID', 'Enter a mobile money number with 10 digits, starting with 0.');
        return { channel, wire: network, provider: NETWORKS[network], number, bankCode: null };
    }
    const number = String(accountNumber).replace(/[\s-]/g, '');
    if (!/^\d{6,20}$/.test(number)) reject(400, 'NUMBER_INVALID', 'Enter the account number, digits only.');
    let banks;
    try {
        banks = await lookup.banks();
    } catch (err) {
        if (!(err instanceof NameLookupUnavailable)) throw err;
        reject(503, 'BANKS_UNAVAILABLE', 'The list of banks could not be loaded. Try again in a moment.');
    }
    const bank = banks.find((b) => b.code === bankCode);
    if (!bank) reject(400, 'BANK_UNKNOWN', 'Choose your bank from the list.');
    return { channel, wire: 'BANK', provider: bank.name, number, bankCode };
}

/** Take one of today's tries. False when they are used up, or cannot be counted. */
async function mayAsk(prisma, { userId, business }) {
    const store = new AttemptLimitStore(prisma);
    try {
        const person = await store.count(`account-name:person:${userId}`, DAY_MS);
        if (person > TRIES.person) return false;
        return await store.count(`account-name:business:${business}`, DAY_MS) <= TRIES.business;
    } catch (err) {
        logger.error({ err, userId }, '[receivingAccount] tries could not be counted; nothing was asked');
        return false;
    }
}

/** { name } when found, { missing: true }, or { reason } when nobody can say. */
async function askName(prisma, lookup, { userId, business, to }) {
    if (!lookup.isOn()) return { reason: 'OFF' };
    const key = keptKey([business, to.wire, to.bankCode || '', to.number]);
    const before = kept.get(key);
    if (before && before.until > Date.now()) return before.answer;
    if (!(await mayAsk(prisma, { userId, business }))) return { reason: 'LIMIT' };
    try {
        const name = await lookup.nameOn({ channel: to.wire, receiver: to.number, bankCode: to.bankCode });
        const answer = name ? { name } : { missing: true };
        if (kept.size >= KEPT_MOST) kept.delete(kept.keys().next().value);
        kept.set(key, { answer, until: Date.now() + KEPT_MS });
        return answer;
    } catch (err) {
        if (!(err instanceof NameLookupUnavailable)) throw err;
        return { reason: 'UNAVAILABLE' };
    }
}

const PEOPLE = { businessName: true, kybStatus: true, isSuspended: true, userId: true, user: { select: { legalName: true, kycStatus: true } } };

/** How a name compares today, and whether it may go live without Azaman. */
function compare(profile, name) {
    if (!name) return { match: 'UNCHECKED', live: false };
    if (sameName(name, profile.businessName)) return { match: 'BUSINESS', live: profile.kybStatus === 'VERIFIED' };
    if (profile.user?.kycStatus === 'VERIFIED' && sameName(name, profile.user.legalName)) return { match: 'OWNER', live: true };
    return { match: 'DIFFERENT', live: false };
}

const question = (name, businessName) => `This number belongs to ${name}. Your business is ${businessName}. `
    + 'Customers will see this name when they pay. Use this number?';

const SAID = Object.freeze({
    OFF: 'We cannot check names right now. You can send this number to Azaman to check.',
    UNAVAILABLE: 'We could not check the name just now. Try again, or send this number to Azaman to check.',
    LIMIT: 'You have checked several numbers today. Send this one to Azaman to check, or try again tomorrow.',
});

async function ownBusiness(db, userId, business) {
    const profile = await db.businessProfile.findUnique({ where: { id: business }, select: PEOPLE });
    if (!profile || profile.userId !== userId) reject(403, 'OWNER_ONLY', 'Only the owner of the business can do this.');
    if (profile.isSuspended) reject(403, 'BUSINESS_SUSPENDED', 'This business is suspended. Contact support.');
    return profile;
}

const activity = (db, { userId, business, action, revision = null, reason = null }) => db.$executeRaw`
    INSERT INTO "ShopPaymentActivity" (actor,action,business,revision,reason)
    VALUES (${userId}::int,${action},${business},${revision},${reason})`;

async function banksToChoose(app) {
    const lookup = lookupOf(app);
    if (!lookup.isOn()) return { banks: [], on: false };
    try {
        return { banks: await lookup.banks(), on: true };
    } catch (err) {
        if (!(err instanceof NameLookupUnavailable)) throw err;
        return reject(503, 'BANKS_UNAVAILABLE', 'The list of banks could not be loaded. Try again in a moment.');
    }
}

async function checkAccount(prisma, app, { userId, business, input }) {
    const profile = await ownBusiness(prisma, userId, business);
    const lookup = lookupOf(app);
    const to = await target(lookup, input);
    const found = await askName(prisma, lookup, { userId, business, to });
    logger.info({ userId, business, channel: to.wire, number: mask(to.number), found: Boolean(found.name), reason: found.reason }, '[receivingAccount] name check');
    if (found.missing) {
        await activity(prisma, { userId, business, action: 'NAME_CHECK', reason: 'NOT_FOUND' });
        reject(404, 'ACCOUNT_NOT_FOUND', `There is no ${to.provider} account with this number. Check the network and the number.`);
    }
    const name = found.name ?? null;
    const { match, live } = compare(profile, name);
    await activity(prisma, { userId, business, action: 'NAME_CHECK', reason: match });
    const until = Date.now() + TOKEN_MS;
    return {
        name, match, businessName: profile.businessName,
        provider: to.provider, accountNumber: to.number,
        // Live as soon as it is saved, or after Azaman has looked at it.
        liveAtOnce: live,
        question: match === 'DIFFERENT' ? question(name, profile.businessName) : null,
        ...(match === 'UNCHECKED' ? { reason: found.reason, message: SAID[found.reason] } : {}),
        checkToken: seal({ use: 'receiving-account', userId, business, to, name, until }),
        checkTokenExpiresAt: new Date(until).toISOString(),
    };
}

/** What a check found, from its token. Refuses anyone else's, and an old one. */
function openToken(token, { userId, business }) {
    let held = null;
    try {
        if (cipher.isEncrypted(token)) held = read(token);
    } catch { /* not ours */ }
    if (held?.use !== 'receiving-account' || held.userId !== userId || held.business !== business) {
        reject(400, 'CHECK_AGAIN', 'Check the number again before saving it.');
    }
    if (!(held.until > Date.now())) reject(409, 'CHECK_AGAIN', 'This check is no longer fresh. Check the number again.');
    return held;
}

/** Everything that can refuse a save before the owner proves who they are. */
async function readyToSave(prisma, { userId, business, checkToken, acceptDifferentName }) {
    const held = openToken(checkToken, { userId, business });
    const profile = await ownBusiness(prisma, userId, business);
    // Compared again: the business may have been renamed since the check.
    const verdict = compare(profile, held.name);
    if (verdict.match === 'DIFFERENT' && acceptDifferentName !== true) {
        const refusal = Object.assign(new Error(question(held.name, profile.businessName)), {
            accountName: held.name, businessName: profile.businessName,
        });
        throw Object.assign(refusal, { status: 409, code: 'DIFFERENT_NAME' });
    }
    return { held, verdict };
}

/**
 * Write the account. `live` puts it in use now. Otherwise an approved account
 * of this owner stays in use and the new one waits beside it. Every version is
 * kept for the payments made to it (./outsidePayments/accounts).
 */
async function putAccount(tx, { business, owner, details, live }) {
    const revision = randomUUID();
    const sealed = seal(details);
    await keepVersions(tx, business);
    await tx.$executeRaw`INSERT INTO "ShopReceivingAccount" AS a (business,owner,revision,details,approved)
        VALUES (${business},${owner}::int,${revision},${sealed},${live}::boolean)
        ON CONFLICT (business) DO UPDATE SET
            revision=CASE WHEN a.approved=false OR a.owner<>excluded.owner OR excluded.approved THEN excluded.revision ELSE a.revision END,
            details=CASE WHEN a.approved=false OR a.owner<>excluded.owner OR excluded.approved THEN excluded.details ELSE a.details END,
            approved=CASE WHEN a.approved=false OR a.owner<>excluded.owner OR excluded.approved THEN excluded.approved ELSE true END,
            "pendingRevision"=CASE WHEN a.approved=false OR a.owner<>excluded.owner OR excluded.approved THEN NULL ELSE excluded.revision END,
            "pendingDetails"=CASE WHEN a.approved=false OR a.owner<>excluded.owner OR excluded.approved THEN NULL ELSE excluded.details END,
            "pendingAt"=CASE WHEN a.approved=false OR a.owner<>excluded.owner OR excluded.approved THEN NULL ELSE clock_timestamp() END,
            owner=excluded.owner`;
    await keepVersions(tx, business);
    return revision;
}

async function saveAccount(prisma, { userId, business, held, verdict }) {
    const { to, name } = held;
    const details = {
        channel: to.channel, provider: to.provider, accountName: name ?? NOT_CHECKED, accountNumber: to.number,
        check: { match: verdict.match, name, at: new Date().toISOString() },
    };
    const revision = await prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRaw`SELECT "userId" FROM "BusinessProfile" WHERE id=${business} FOR UPDATE`;
        if (row?.userId !== userId) reject(403, 'OWNER_ONLY', 'Only the owner of the business can do this.');
        const saved = await putAccount(tx, { business, owner: userId, details, live: verdict.live });
        await activity(tx, { userId, business, action: 'OWNER_AUTHORISED', revision: saved, reason: verdict.match });
        if (verdict.live) {
            await activity(tx, { userId, business, action: 'APPROVED_BY_NAME', revision: saved, reason: verdict.match });
            // As an approval by Azaman does: only orders that never showed any details.
            await tx.$executeRaw`UPDATE "ShopReceipt" SET revision=${saved},updated=NOW()
                WHERE business=${business} AND owner=${userId}::int AND revision IS NULL AND version=1`;
        }
        return saved;
    });
    return {
        approved: verdict.live, waitingForAzaman: !verdict.live, revision,
        account: { channel: to.channel, provider: to.provider, accountName: name, accountNumber: to.number, match: verdict.match },
    };
}

/** The owner takes every detail away. Nobody is shown an account after this. */
async function removeAccount(prisma, { userId, business }) {
    await ownBusiness(prisma, userId, business);
    return prisma.$transaction(async (tx) => {
        await keepVersions(tx, business);
        const removed = await tx.$executeRaw`DELETE FROM "ShopReceivingAccount" WHERE business=${business} AND owner=${userId}::int`;
        if (removed) await activity(tx, { userId, business, action: 'OWNER_REMOVED' });
        return { removed: removed > 0 };
    });
}

module.exports = {
    TRIES, NOT_CHECKED, mask, mobileNumber, compare, banksToChoose, checkAccount, readyToSave, saveAccount, putAccount, removeAccount,
    forgetKept: () => kept.clear(),
};
