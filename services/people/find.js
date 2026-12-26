// services/people/find.js
// =============================================================================
// One search for whoever helps somebody. It takes what the person has at hand:
// their Azaman ID, username, name, email or phone number, or a number they read
// off their own screen (an order, a bill, a stay, a trip, a table, a till
// receipt, a support conversation, a business).
//
// The support view (`contacts: false`) finds an email or a phone number only
// when all of it was given, and shows them in part: a support person can check
// what somebody tells them, and cannot collect addresses.
// =============================================================================
'use strict';

const { numberOf } = require('../support/rules');
const { normalizeAzamanId } = require('../transitBoardingService');
const { keptFor } = require('../onboarding/pastUsernames');

const MOST = 12;
const PERSON = {
    id: true, azamanId: true, username: true, displayName: true, profilePictureUrl: true, role: true,
    email: true, phoneNumber: true, banStatus: true, isDeleted: true, lastSeenAt: true, createdAt: true,
};

const partOfEmail = (email) => (email ? String(email).replace(/^(.)[^@]*(@.*)$/, '$1•••$2') : null);
const partOfPhone = (phone) => (phone ? `•••• ${String(phone).replace(/\D/g, '').slice(-3)}` : null);

/** The person as shown to whoever looks. */
function shown({ email, phoneNumber, banStatus, ...person }, { contacts }) {
    return {
        ...person,
        email: contacts ? email : partOfEmail(email),
        phoneNumber: contacts ? phoneNumber : partOfPhone(phoneNumber),
        contactsInPart: !contacts,
        banned: banStatus !== 'ACTIVE',
        banStatus,
    };
}

// Whose number is it? Each names the person behind it, and what it is.
// `nameless`: made by a business for a guest without an account, perhaps.
const NUMBERS = [
    { what: 'ORDER', table: 'businessOrder', field: 'orderRef', person: 'customerId', nameless: true },
    { what: 'BILL', table: 'businessInvoice', field: 'invoiceRef', person: 'customerId' },
    { what: 'STAY', table: 'reservation', field: 'reservationRef', person: 'customerId', nameless: true },
    { what: 'TRIP', table: 'transitBooking', field: 'bookingRef', person: 'customerId', nameless: true },
    { what: 'TABLE', table: 'tableBooking', field: 'bookingRef', person: 'customerId', nameless: true },
    { what: 'BILL', table: 'sharedBillPayment', field: 'receiptRef', person: 'payerId' },
    { what: 'BUSINESS', table: 'businessProfile', field: 'bizId', person: 'userId' },
];

async function behindNumber(prisma, text) {
    const ticket = /^s-?\d+$/i.test(text) ? numberOf(text) : null;
    if (ticket) {
        const row = await prisma.supportConversation.findUnique({ where: { number: ticket }, select: { userId: true } });
        return row ? [{ userId: row.userId, what: 'SUPPORT', reference: `S-${1000 + ticket}` }] : [];
    }
    if (text.length < 5 || !/\d/.test(text) || /\s/.test(text)) return [];
    const spelled = [...new Set([text, text.toUpperCase(), text.toLowerCase()])];
    const found = await Promise.all(NUMBERS.map(async ({ what, table, field, person, nameless }) => {
        const row = await prisma[table].findFirst({
            where: { [field]: { in: spelled }, ...(nameless ? { [person]: { not: null } } : {}) }, select: { [person]: true, [field]: true },
        });
        return row ? { userId: row[person], what, reference: row[field] } : null;
    }));
    return found.filter(Boolean);
}

/**
 * @param {{ contacts?: boolean }} may  whether whole emails and phone numbers may be seen
 * @returns {Promise<{ people: Array<object> }>} the closest first, each with `by`: why they were found
 */
async function findPeople(prisma, q, { contacts = false } = {}) {
    const text = typeof q === 'string' ? q.replace(/\0/g, '').trim().replace(/^@/, '').slice(0, 100) : '';
    if (text.length < 2) return { people: [] };
    const digits = text.replace(/\D/g, '');
    const isPhone = /^\+?[\d\s()-]+$/.test(text) && digits.length >= 9;
    const local = digits.replace(/^(00)?233|^0/, '');
    const azamanId = /^(?:azm-?)?\s*\d{1,9}$/i.test(text) ? normalizeAzamanId(text) : null;
    const contains = { contains: text, mode: 'insensitive' };
    const same = { equals: text, mode: 'insensitive' };

    const [exact, numbers, near, before] = await Promise.all([
        prisma.user.findMany({
            where: {
                OR: [
                    { username: same }, { email: same }, ...(azamanId ? [{ azamanId }] : []),
                    ...(isPhone && local.length >= 9 ? [{ phoneNumber: { endsWith: local } }] : []),
                ],
            },
            take: MOST, select: PERSON,
        }),
        behindNumber(prisma, text),
        prisma.user.findMany({
            where: {
                isDeleted: false,
                OR: [
                    { username: contains }, { displayName: contains }, ...(/\d{3}/.test(text) ? [{ azamanId: contains }] : []),
                    ...(contacts ? [{ email: contains }, { legalName: contains }, ...(isPhone ? [{ phoneNumber: { contains: local } }] : [])] : []),
                ],
            },
            orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }], take: MOST, select: PERSON,
        }),
        keptFor(prisma, text),
    ]);
    if (before) numbers.push({ userId: before, what: 'OLD_USERNAME', reference: `@${text.toLowerCase()}` });
    const behind = numbers.length === 0 ? [] : await prisma.user.findMany({ where: { id: { in: numbers.map((n) => n.userId) } }, select: PERSON });

    const people = new Map();
    const add = (person, by) => { if (!people.has(person.id)) people.set(person.id, { ...shown(person, { contacts }), by }); };
    for (const n of numbers) {
        const person = behind.find((p) => p.id === n.userId);
        if (person) add(person, { what: n.what, reference: n.reference });
    }
    for (const person of exact) add(person, { what: 'EXACT', reference: null });
    for (const person of near) add(person, { what: 'NAME', reference: null });
    return { people: [...people.values()].slice(0, MOST) };
}

module.exports = { findPeople, shown, PERSON };
