'use strict';
// =============================================================================
// Backup codes for the authenticator: ten codes, each good for one sign-in, for
// the day the phone with the authenticator is lost.
//
// One row for each account ("AuthenticatorBackupCodes"). "digests" holds the
// digests of the codes that are still unused, so
//   using a code       is one UPDATE that removes its digest. The row lock
//                      orders simultaneous requests, and the one that waited
//                      finds the digest gone;
//   making a new set   replaces the row, which ends every older code.
//
// A set belongs to the authenticator it was made for. The row and every digest
// are bound to that secret, so turning the authenticator off, or setting up a
// new one, ends the codes without anything having to delete them.
//
// A code is ten random characters (50 bits), digested with scrypt and a salt of
// its set. The codes are shown once, when they are made, and never logged.
//
// They stand in for the authenticator when signing in (signInCode.js), and
// nowhere else: not to move money, not to turn the authenticator off, not to
// delete an account. Those keep asking for a code from the authenticator.
// =============================================================================

const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);

const CODES_IN_A_SET = 10;
const CODE_LENGTH = 10;
/** With this many left, or fewer, the person is told to make new ones. */
const FEW_LEFT = 3;
// Crockford's 32 letters and digits: no I, L, O or U.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const newCode = () => Array.from({ length: CODE_LENGTH }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const forReading = (code) => `${code.slice(0, 5)}-${code.slice(5)}`;

/**
 * What the person typed as a code, or null when it cannot be one. Letter case,
 * spaces and dashes do not matter, and look-alikes are read as the character
 * that is really used. An authenticator code has six digits, so the two are
 * never confused.
 */
function readCode(typed) {
    if (typeof typed !== 'string' || typed.length > 40) return null;
    const code = typed.toUpperCase().replace(/[\s\u2010-\u2015-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    return code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

const digestOf = async (code, salt, secret) => (await scrypt(code, `${salt}:${secret}`, 32)).toString('base64');
const secretDigestOf = (salt, secret) => crypto.createHash('sha256').update(`${salt}:${secret}`).digest('base64');

/**
 * Make a set for the authenticator the account has now. The older set ends.
 * @returns {Promise<string[]>} the codes, readable. This is the only time they exist.
 */
async function makeBackupCodes(prisma, { userId, secret }) {
    if (!Number.isInteger(userId) || typeof secret !== 'string' || !secret) throw new Error('makeBackupCodes: no authenticator');
    const codes = new Set();
    while (codes.size < CODES_IN_A_SET) codes.add(newCode());
    const salt = crypto.randomBytes(16).toString('base64');
    const set = {
        salt,
        secretDigest: secretDigestOf(salt, secret),
        digests: await Promise.all([...codes].map((code) => digestOf(code, salt, secret))),
        createdAt: new Date(),
    };
    await prisma.authenticatorBackupCodes.upsert({ where: { userId }, create: { userId, ...set }, update: set });
    return [...codes].map(forReading);
}

/**
 * Use one code. Exactly one of any number of simultaneous requests gets it.
 * @returns {Promise<{ok: true, left: number}|{ok: false}>}
 */
async function useBackupCode(prisma, { userId, secret, code }) {
    const typed = readCode(code);
    if (!typed || typeof secret !== 'string' || !secret) return { ok: false };
    const set = await prisma.authenticatorBackupCodes.findUnique({ where: { userId }, select: { salt: true } });
    if (!set) return { ok: false };
    const digest = await digestOf(typed, set.salt, secret);
    const [used] = await prisma.$queryRaw`
        UPDATE "AuthenticatorBackupCodes" SET "digests" = array_remove("digests", ${digest})
        WHERE "userId" = ${userId} AND "secretDigest" = ${secretDigestOf(set.salt, secret)} AND ${digest} = ANY("digests")
        RETURNING COALESCE(array_length("digests", 1), 0)::int AS left`;
    return used ? { ok: true, left: used.left } : { ok: false };
}

/** How many codes still work, and when they were made. Never the codes. */
async function backupCodeStatus(prisma, { userId, secret }) {
    const set = await prisma.authenticatorBackupCodes.findUnique({ where: { userId } });
    if (!set || !secret || set.secretDigest !== secretDigestOf(set.salt, secret)) return { left: 0, madeAt: null };
    return { left: set.digests.length, madeAt: set.createdAt.toISOString() };
}

module.exports = { makeBackupCodes, useBackupCode, backupCodeStatus, readCode, CODES_IN_A_SET, FEW_LEFT };
