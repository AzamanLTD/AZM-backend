// services/earlyAccess/signupService.js
// =============================================================================
// Asking to be told when a locked feature opens. A sign-up is one row, kept
// only after it is stored, and asking again changes nothing: the unique keys
// are the dedupe, so a retry, a double tap or a lost response all end the same.
//
//   Signed in   one row per (user, feature). Only the user id is kept; the
//               contact is the account's own, read when the feature opens.
//   Anonymous   one row per (contact, feature) with the one contact given.
//
// Counts for the admin are exact and carry no names or contacts.
// =============================================================================
'use strict';

const crypto = require('crypto');
const { FEATURES, normaliseFeature, normaliseEmail, normalisePhone } = require('./features');
const { EarlyAccessError } = require('./launchEdition');

const isUniqueViolation = (err) => !!err && err.code === 'P2002';

function contactFrom(body) {
    const email = normaliseEmail(body.email);
    const phone = normalisePhone(body.phone);
    if (body.email != null && body.email !== '' && !email) throw new EarlyAccessError('INVALID_EMAIL', 'That email does not look right.');
    if (body.phone != null && body.phone !== '' && !phone) throw new EarlyAccessError('INVALID_PHONE', 'That phone number does not look right.');
    if (!email && !phone) throw new EarlyAccessError('CONTACT_REQUIRED', 'Give an email or a phone number so we can tell you.');
    // One contact is kept: the email when both are sent.
    return email ? { email, phone: null, contactKey: `e:${email}` } : { email: null, phone, contactKey: `p:${phone}` };
}

const present = (row) => ({ feature: row.feature, joinedAt: row.createdAt.toISOString() });

/**
 * Adds the sign-up, or finds the one already there. Returns { signup, created }.
 * `user` is req.user or null.
 */
async function join(prisma, { user, body }) {
    const input = body && typeof body === 'object' ? body : {};
    const feature = normaliseFeature(input.feature);
    if (!feature) throw new EarlyAccessError('UNKNOWN_FEATURE', `Unknown feature. Allowed: ${FEATURES.join(', ')}.`);

    let who;
    if (user && user.id) {
        who = { where: { userId_feature: { userId: user.id, feature } }, data: { userId: user.id } };
    } else {
        const contact = contactFrom(input);
        who = { where: { contactKey_feature: { contactKey: contact.contactKey, feature } }, data: contact };
    }

    const existing = await prisma.earlyAccessSignup.findUnique({ where: who.where });
    if (existing) return { signup: present(existing), created: false };
    try {
        const row = await prisma.earlyAccessSignup.create({ data: { id: crypto.randomUUID(), feature, ...who.data } });
        return { signup: present(row), created: true };
    } catch (err) {
        // Lost a race with the same request: the row is there now.
        if (!isUniqueViolation(err)) throw err;
        const row = await prisma.earlyAccessSignup.findUnique({ where: who.where });
        if (!row) throw err;
        return { signup: present(row), created: false };
    }
}

async function mine(prisma, userId) {
    const rows = await prisma.earlyAccessSignup.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.filter((r) => FEATURES.includes(r.feature)).map(present);
}

async function leave(prisma, { userId, feature: raw }) {
    const feature = normaliseFeature(raw);
    if (!feature) throw new EarlyAccessError('UNKNOWN_FEATURE', `Unknown feature. Allowed: ${FEATURES.join(', ')}.`);
    const result = await prisma.earlyAccessSignup.deleteMany({ where: { userId, feature } });
    return { feature, left: result.count > 0 };
}

/** Exact counts per feature; a feature nobody asked for is 0 (the count is known, it is zero). */
async function counts(prisma) {
    const [signedIn, anonymous] = await Promise.all([
        prisma.earlyAccessSignup.groupBy({ by: ['feature'], where: { userId: { not: null } }, _count: { _all: true } }),
        prisma.earlyAccessSignup.groupBy({ by: ['feature'], where: { userId: null }, _count: { _all: true } }),
    ]);
    const out = Object.fromEntries(FEATURES.map((f) => [f, { total: 0, signedIn: 0, anonymous: 0 }]));
    for (const [rows, key] of [[signedIn, 'signedIn'], [anonymous, 'anonymous']]) {
        for (const g of rows) {
            if (!out[g.feature]) continue;
            out[g.feature][key] += g._count._all;
            out[g.feature].total += g._count._all;
        }
    }
    return out;
}

module.exports = { join, mine, leave, counts, contactFrom };
