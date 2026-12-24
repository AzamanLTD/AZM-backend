// services/devBadgeService.js — staff give and remove the Dev badge.
//
// The badge is decoration (services/teamBadgeService.js). An account must exist
// before it can hold one. A waiting email is never stored: sign-up does not
// prove that an email belongs to the person, so a stranger could claim it. For
// the same reason staff look the person up and check who it is before giving.
'use strict';

const { audit } = require('../utils/audit');
const { ACTIVE_ACCOUNT, teamBadgesFor } = require('./teamBadgeService');

const AZAMAN_ID_RE = /^AZM-\d{9}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const MAX_INT = 2147483647;

class DevBadgeError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'DevBadgeError';
        this.status = status;
        this.code = code;
    }
}

const PERSON = { id: true, azamanId: true, username: true, displayName: true, profilePictureUrl: true };
const BADGE = {
    givenAt: true,
    user: { select: PERSON },
    givenBy: { select: { id: true, username: true, displayName: true } },
};

const inEmailCase = (value) => String(value).trim().toLowerCase();

/** The live account with this email or Azaman ID, or a plain refusal. */
async function accountFor(prisma, { email, azamanId } = {}) {
    if (Boolean(email) === Boolean(azamanId)) {
        throw new DevBadgeError(400, 'PERSON_REQUIRED', 'Enter an email or an Azaman ID.');
    }
    let account;
    if (azamanId) {
        const id = String(azamanId).trim().toUpperCase();
        if (!AZAMAN_ID_RE.test(id)) {
            throw new DevBadgeError(400, 'INVALID_AZAMAN_ID', 'An Azaman ID looks like AZM- followed by 9 digits.');
        }
        account = await prisma.user.findUnique({
            where: { azamanId: id }, select: { ...PERSON, createdAt: true, isDeleted: true, banStatus: true },
        });
    } else {
        const wanted = inEmailCase(email);
        if (!EMAIL_RE.test(wanted)) throw new DevBadgeError(400, 'INVALID_EMAIL', 'Enter a full email address.');
        // Sign-up stores emails in lower case.
        account = await prisma.user.findUnique({
            where: { email: wanted }, select: { ...PERSON, createdAt: true, isDeleted: true, banStatus: true },
        });
    }
    if (!account || account.isDeleted) {
        throw new DevBadgeError(404, 'ACCOUNT_NOT_FOUND',
            `Nobody on Azaman uses this ${azamanId ? 'Azaman ID' : 'email'}. The person must join Azaman first.`);
    }
    if (account.banStatus !== ACTIVE_ACCOUNT.banStatus) {
        throw new DevBadgeError(409, 'ACCOUNT_NOT_ACTIVE', 'This account is suspended, so it cannot be given a badge.');
    }
    const { isDeleted, banStatus, ...person } = account;
    return person;
}

/** Who would get the badge, so staff can check before giving it. */
async function findPerson(prisma, by) {
    const person = await accountFor(prisma, by);
    const held = await prisma.devBadge.findUnique({ where: { userId: person.id }, select: { userId: true } });
    return { person, hasDevBadge: Boolean(held) };
}

/**
 * Everyone given a Dev badge, newest first, and the admins, whose badge is
 * automatic. `teamBadge` is what others see: null while an account is suspended
 * or closed, ADMIN for a developer who is also an admin.
 */
async function listDevBadges(prisma) {
    const [rows, admins] = await Promise.all([
        prisma.devBadge.findMany({ orderBy: [{ givenAt: 'desc' }, { userId: 'desc' }], select: BADGE }),
        prisma.user.findMany({ where: { ...ACTIVE_ACCOUNT, role: 'ADMIN' }, orderBy: { id: 'asc' }, select: PERSON }),
    ]);
    const shown = await teamBadgesFor(prisma, rows.map((r) => r.user.id));
    return {
        devs: rows.map((r) => ({ ...r, teamBadge: shown.get(r.user.id) || null })),
        admins: admins.map((user) => ({ user, teamBadge: 'ADMIN' })),
    };
}

const record = (tx, actor, ipAddress, action, person) => audit(tx, {
    actorId: actor.id, actorName: actor.username, action,
    targetType: 'USER', targetId: String(person.id), ipAddress,
    metadata: { username: person.username, azamanId: person.azamanId },
}, { throwOnError: true });

/** Give the badge. Giving it again answers with the first one and records nothing. */
async function giveDevBadge(prisma, { actor, ipAddress, email, azamanId }) {
    const person = await accountFor(prisma, { email, azamanId });
    const held = () => prisma.devBadge.findUnique({ where: { userId: person.id }, select: BADGE });

    let badge = await held();
    let given = false;
    if (!badge) {
        try {
            badge = await prisma.$transaction(async (tx) => {
                const row = await tx.devBadge.create({ data: { userId: person.id, givenById: actor.id }, select: BADGE });
                await record(tx, actor, ipAddress, 'GIVE_DEV_BADGE', person);
                return row;
            });
            given = true;
        } catch (err) {
            // P2002: another request gave it first.
            if (!err || err.code !== 'P2002') throw err;
            badge = await held();
            if (!badge) throw err;
        }
    }
    const teamBadge = (await teamBadgesFor(prisma, [person.id])).get(person.id) || null;
    return { dev: { ...badge, teamBadge }, given };
}

/** Remove the badge. Removing one that is not there changes and records nothing. */
async function removeDevBadge(prisma, { actor, ipAddress, userId }) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0 || id > MAX_INT) {
        throw new DevBadgeError(400, 'INVALID_USER', 'Choose a person from the list.');
    }
    return prisma.$transaction(async (tx) => {
        const { count } = await tx.devBadge.deleteMany({ where: { userId: id } });
        if (count === 0) return false;
        const person = await tx.user.findUnique({ where: { id }, select: { id: true, username: true, azamanId: true } });
        await record(tx, actor, ipAddress, 'REMOVE_DEV_BADGE', person || { id, username: null, azamanId: null });
        return true;
    });
}

module.exports = { DevBadgeError, findPerson, listDevBadges, giveDevBadge, removeDevBadge };
