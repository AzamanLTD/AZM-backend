// services/azamanTeamService.js — who is on the Azaman team, and as what.
//
// One AzamanTeamRole row per person and role, so someone can hold several. DEV
// is the only role now; it puts "Dev" beside the name (services/
// teamBadgeService.js) and grants nothing. Admins are not stored here: an admin
// is an account whose role is ADMIN.
//
// An account must exist before it can hold a role. A waiting email is never
// stored: sign-up does not prove that an email belongs to the person, so a
// stranger could claim it. For the same reason staff look the person up and
// check who it is before giving.
'use strict';

const { audit } = require('../utils/audit');
const { ACTIVE_ACCOUNT, teamBadgesFor } = require('./teamBadgeService');

/** The roles staff can give, as in the AzamanTeamRoleName enum. */
const TEAM_ROLES = Object.freeze(['DEV']);

const AZAMAN_ID_RE = /^AZM-\d{9}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
const MAX_INT = 2147483647;

class AzamanTeamError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'AzamanTeamError';
        this.status = status;
        this.code = code;
    }
}

const PERSON = { id: true, azamanId: true, username: true, displayName: true, profilePictureUrl: true };
const HELD = { role: true, givenAt: true, givenBy: { select: { id: true, username: true, displayName: true } } };

function teamRole(value) {
    if (!TEAM_ROLES.includes(value)) {
        throw new AzamanTeamError(400, 'INVALID_TEAM_ROLE', `Choose a team role: ${TEAM_ROLES.join(', ')}.`);
    }
    return value;
}

/** The live account with this email or Azaman ID, or a plain refusal. */
async function accountFor(prisma, { email, azamanId } = {}) {
    if (Boolean(email) === Boolean(azamanId)) {
        throw new AzamanTeamError(400, 'PERSON_REQUIRED', 'Enter an email or an Azaman ID.');
    }
    let where;
    if (azamanId) {
        where = { azamanId: String(azamanId).trim().toUpperCase() };
        if (!AZAMAN_ID_RE.test(where.azamanId)) {
            throw new AzamanTeamError(400, 'INVALID_AZAMAN_ID', 'An Azaman ID looks like AZM- followed by 9 digits.');
        }
    } else {
        // Sign-up stores emails in lower case.
        where = { email: String(email).trim().toLowerCase() };
        if (!EMAIL_RE.test(where.email)) throw new AzamanTeamError(400, 'INVALID_EMAIL', 'Enter a full email address.');
    }
    const account = await prisma.user.findUnique({
        where, select: { ...PERSON, createdAt: true, isDeleted: true, banStatus: true },
    });
    if (!account || account.isDeleted) {
        throw new AzamanTeamError(404, 'ACCOUNT_NOT_FOUND',
            `Nobody on Azaman uses this ${azamanId ? 'Azaman ID' : 'email'}. The person must join Azaman first.`);
    }
    if (account.banStatus !== ACTIVE_ACCOUNT.banStatus) {
        throw new AzamanTeamError(409, 'ACCOUNT_NOT_ACTIVE', 'This account is suspended, so it cannot join the team.');
    }
    const { isDeleted, banStatus, ...person } = account;
    return person;
}

const rolesOf = (prisma, userId) => prisma.azamanTeamRole.findMany({
    where: { userId }, orderBy: { role: 'asc' }, select: HELD,
});

/** Who would join, and the roles they hold already, so staff can check first. */
async function findPerson(prisma, by) {
    const person = await accountFor(prisma, by);
    return { person, roles: (await rolesOf(prisma, person.id)).map((r) => r.role) };
}

/**
 * Everyone with a team role, the newest first, and the admins, whose badge is
 * automatic. `teamBadge` is what others see: null while an account is suspended
 * or closed, ADMIN for a developer who is also an admin.
 */
async function listTeam(prisma) {
    const [rows, admins] = await Promise.all([
        prisma.azamanTeamRole.findMany({
            orderBy: [{ givenAt: 'desc' }, { userId: 'desc' }, { role: 'asc' }],
            select: { ...HELD, user: { select: PERSON } },
        }),
        prisma.user.findMany({ where: { ...ACTIVE_ACCOUNT, role: 'ADMIN' }, orderBy: { id: 'asc' }, select: PERSON }),
    ]);
    const shown = await teamBadgesFor(prisma, rows.map((r) => r.user.id));
    const members = new Map();
    for (const { user, ...held } of rows) {
        if (!members.has(user.id)) members.set(user.id, { user, teamBadge: shown.get(user.id) || null, roles: [] });
        members.get(user.id).roles.push(held);
    }
    return { members: [...members.values()], admins: admins.map((user) => ({ user, teamBadge: 'ADMIN' })) };
}

const record = (tx, actor, ipAddress, action, person, role) => audit(tx, {
    actorId: actor.id, actorName: actor.username, action,
    targetType: 'USER', targetId: String(person.id), ipAddress,
    metadata: { role, username: person.username, azamanId: person.azamanId },
}, { throwOnError: true });

/** Give a role. Giving it again keeps the first one and records nothing. */
async function giveTeamRole(prisma, { actor, ipAddress, email, azamanId, role: wanted }) {
    const role = teamRole(wanted);
    const { createdAt, ...user } = await accountFor(prisma, { email, azamanId });
    let given = false;
    if (!(await rolesOf(prisma, user.id)).some((r) => r.role === role)) {
        try {
            await prisma.$transaction(async (tx) => {
                await tx.azamanTeamRole.create({ data: { userId: user.id, role, givenById: actor.id } });
                await record(tx, actor, ipAddress, 'GIVE_TEAM_ROLE', user, role);
            });
            given = true;
        } catch (err) {
            // P2002: another request gave it first.
            if (!err || err.code !== 'P2002') throw err;
        }
    }
    const [roles, shown] = [await rolesOf(prisma, user.id), await teamBadgesFor(prisma, [user.id])];
    return { member: { user, teamBadge: shown.get(user.id) || null, roles }, given };
}

/** Remove a role. Removing one that is not held changes and records nothing. */
async function removeTeamRole(prisma, { actor, ipAddress, userId, role: wanted }) {
    const role = teamRole(wanted);
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0 || id > MAX_INT) {
        throw new AzamanTeamError(400, 'INVALID_USER', 'Choose a person from the list.');
    }
    return prisma.$transaction(async (tx) => {
        const { count } = await tx.azamanTeamRole.deleteMany({ where: { userId: id, role } });
        if (count === 0) return false;
        const person = await tx.user.findUnique({ where: { id }, select: { id: true, username: true, azamanId: true } });
        await record(tx, actor, ipAddress, 'REMOVE_TEAM_ROLE', person || { id, username: null, azamanId: null }, role);
        return true;
    });
}

module.exports = { AzamanTeamError, TEAM_ROLES, accountFor, findPerson, listTeam, giveTeamRole, removeTeamRole };
