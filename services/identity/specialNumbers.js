// services/identity/specialNumbers.js
// =============================================================================
// Azaman numbers nobody gets by chance: the first ones, and those that are easy
// to remember. An administrator gives one by hand and it is recorded.
//
//   1            Azaman's own
//   2 to 9,999   kept for people chosen by hand
//   easy ones    all nine digits the same, a straight run, or round (ending in
//                six zeros)
//
// A number is only a nicer number: it gives no right and shows no badge. One
// that was ever given by hand is never given to somebody else, because a friend
// may still have it written down.
// =============================================================================
'use strict';

const { audit } = require('../../utils/audit');

const FIRST_OPEN = 10_000;
const GIVEN = 'GIVE_SPECIAL_NUMBER';
const STRAIGHT = Object.freeze(['012345678', '123456789', '987654321', '876543210']);
const MOST_SHOWN = 500;

const digitsOf = (number) => String(number).padStart(9, '0');
const idOf = (number) => `AZM-${digitsOf(number)}`;

/** True for a number a new account is never given. */
const isKept = (number) => {
    const digits = digitsOf(number);
    return number < FIRST_OPEN || number % 1_000_000 === 0 || /^(\d)\1{8}$/.test(digits) || STRAIGHT.includes(digits);
};

const refuse = (status, code, message) => {
    const { AzamanTeamError } = require('../azamanTeamService');
    throw new AzamanTeamError(status, code, message);
};

/** 7, "7", "000000007" or "AZM-000000007" as 7. */
const readNumber = (value) => {
    const digits = /^(?:AZM-)?(\d{1,9})$/i.exec(String(value ?? '').trim())?.[1];
    const number = digits === undefined ? NaN : Number(digits);
    if (!Number.isInteger(number) || number < 2 || !isKept(number)) {
        refuse(400, 'NOT_A_SPECIAL_NUMBER', 'Choose a number from 2 to 9,999, or one that is easy to remember.');
    }
    return number;
};

const PERSON = { id: true, azamanId: true, username: true, displayName: true, profilePictureUrl: true };

/** Who has a special number now, and the lowest one that is free. */
async function listSpecial(prisma) {
    const people = await prisma.user.findMany({
        where: { azamanId: { gte: idOf(0), lt: idOf(FIRST_OPEN) } }, orderBy: { azamanId: 'asc' }, select: PERSON, take: MOST_SHOWN,
    });
    const used = await prisma.auditLog.findMany({ where: { action: GIVEN }, select: { metadata: true } });
    const taken = new Set([...people.map((p) => p.azamanId), ...used.map((u) => u.metadata?.to)]);
    let next = 2;
    while (next < FIRST_OPEN && taken.has(idOf(next))) next += 1;
    return { people, next: next < FIRST_OPEN ? idOf(next) : null };
}

/** The person's new number; their old one is not used any more. */
async function giveSpecial(prisma, { actor, ipAddress, email, azamanId, number: wanted }) {
    const { accountFor } = require('../azamanTeamService');
    const to = idOf(readNumber(wanted));
    const { createdAt, ...person } = await accountFor(prisma, { email, azamanId });
    if (person.azamanId === to) return { person, given: false };
    try {
        return await prisma.$transaction(async (tx) => {
            const before = await tx.auditLog.findFirst({
                where: { action: GIVEN, metadata: { path: ['to'], equals: to }, NOT: { targetId: String(person.id) } }, select: { id: true },
            });
            if (before) refuse(409, 'NUMBER_USED_BEFORE', 'Somebody had this number before. Choose another.');
            const moved = await tx.user.updateMany({ where: { id: person.id, azamanId: person.azamanId, isDeleted: false }, data: { azamanId: to } });
            if (moved.count !== 1) refuse(409, 'PERSON_CHANGED', 'This account just changed. Look the person up again.');
            await audit(tx, {
                actorId: actor.id, actorName: actor.username, action: GIVEN, targetType: 'USER', targetId: String(person.id), ipAddress,
                metadata: { from: person.azamanId, to, username: person.username },
            }, { throwOnError: true });
            return { person: { ...person, azamanId: to }, given: true };
        });
    } catch (err) {
        if (err?.code === 'P2002') refuse(409, 'NUMBER_TAKEN', 'Somebody has this number. Choose another.');
        throw err;
    }
}

module.exports = { FIRST_OPEN, isKept, idOf, listSpecial, giveSpecial };
