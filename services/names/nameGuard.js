'use strict';
// =============================================================================
// The one check for every name other people see. ./namePolicy says which names
// read as Azaman; this file says who may use one anyway: staff (an account with
// the role ADMIN, or an AzamanTeamRole row), the platform's own accounts (they
// have the role ADMIN) and the businesses, groups and so on that these own.
//
// Nothing stored is ever changed here. Someone who already has a refused name
// keeps it, and saving it again unchanged is not a refusal; staff see those
// names in GET /api/admin/team/refused-names.
// =============================================================================

const logger = require('../../src/config/logger');
const { PERSON, THING, refusalFor } = require('./namePolicy');
const { refuseNewHandle } = require('../onboarding/handlePolicy');

class NameRefusedError extends Error {
    constructor({ code, message }) {
        super(message);
        this.name = 'NameRefusedError';
        this.statusCode = 400;
        this.code = code;
        this.refusalCode = code;
    }
}

const OURS = Object.freeze({ OR: [{ role: 'ADMIN' }, { azamanTeamRoles: { some: {} } }] });

/** Is this account Azaman's? A failed lookup answers no, so the name is refused. */
async function isAzamanAccount(prisma, userId) {
    if (!Number.isInteger(userId)) return false;
    try {
        return Boolean(await prisma.user.findFirst({ where: { id: userId, ...OURS }, select: { id: true } }));
    } catch (err) {
        logger.warn({ err }, '[names] could not tell whether an account is staff; the name is refused');
        return false;
    }
}

/**
 * Why this account may not use this name, or null when it may.
 * @param {object} p
 * @param {string} p.name      the name exactly as it would be stored
 * @param {string} p.kind      PERSON or THING
 * @param {number|Function} p.userId  whose name it is: the person, or the owner of the thing
 * @param {string|Function} [p.stored]  the name stored now
 * The two may be async functions, asked only when the name would be refused.
 */
async function checkName(prisma, { name, kind, userId, stored }) {
    const refusal = refusalFor(name, kind);
    if (!refusal) return null;
    const ask = (value) => (typeof value === 'function' ? value() : value);
    if ((await ask(stored)) === name) return null;
    return (await isAzamanAccount(prisma, await ask(userId))) ? null : refusal;
}

/** The same, for services that answer by throwing. */
async function assertName(prisma, args) {
    const refusal = await checkName(prisma, args);
    if (refusal) throw new NameRefusedError(refusal);
}

// ── Names already stored that would be refused now ──────────────────────────
const thing = (field, name) => ({ field, name, refusal: refusalFor(name, THING) });
const LISTS = {
    PEOPLE: {
        model: 'user',
        where: { isDeleted: false },
        select: { username: true, displayName: true },
        owner: (row) => row.id,
        names: (row) => [
            { field: 'username', name: row.username, refusal: refuseNewHandle(row.username) },
            { field: 'displayName', name: row.displayName, refusal: refusalFor(row.displayName, PERSON) },
        ],
    },
    BUSINESSES: {
        model: 'businessProfile',
        select: { userId: true, businessName: true, businessMeta: true },
        owner: (row) => row.userId,
        names: (row) => [thing('businessName', row.businessName), thing('rideLiveryName', row.businessMeta?.rideLivery?.name)],
    },
    // Susu groups are here too: their name is their group chat's.
    GROUPS: { model: 'groupChat', select: { name: true, createdById: true }, owner: (row) => row.createdById, names: (row) => [thing('name', row.name)] },
    SHARED_SAVINGS: { model: 'sharedVault', select: { name: true, creatorId: true }, owner: (row) => row.creatorId, names: (row) => [thing('name', row.name)] },
    DEALS: { model: 'ticket', select: { name: true, creatorId: true }, owner: (row) => row.creatorId, names: (row) => [thing('name', row.name)] },
    HIGHLIGHTS: { model: 'storyHighlight', select: { title: true, userId: true }, owner: (row) => row.userId, names: (row) => [thing('title', row.title)] },
    LOYALTY: {
        model: 'loyaltyProgram',
        select: { name: true, businessProfile: { select: { userId: true } } },
        owner: (row) => row.businessProfile?.userId ?? null,
        names: (row) => [thing('name', row.name)],
    },
};
const REFUSED_NAME_KINDS = Object.freeze(Object.keys(LISTS));
const BATCH = 500;
const MAX_BATCHES = 10;
const ENOUGH = 50;

class RefusedNamesQueryError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

/**
 * One page of the names that would be refused now. The folding cannot be done
 * in SQL, so rows are read in batches; a page ends once it has enough names or
 * has read BATCH * MAX_BATCHES rows. It can be empty with more to come: the end
 * is `nextCursor` null, never an empty page.
 */
async function listRefusedNames(prisma, { kind = 'PEOPLE', cursor } = {}) {
    if (!REFUSED_NAME_KINDS.includes(kind)) {
        throw new RefusedNamesQueryError('INVALID_KIND', `Choose what to list: ${REFUSED_NAME_KINDS.join(', ')}.`);
    }
    const list = LISTS[kind];
    const numericId = kind === 'PEOPLE' || kind === 'HIGHLIGHTS';
    let after = null;
    if (cursor !== undefined && cursor !== '') {
        after = numericId ? Number(cursor) : String(cursor);
        if (numericId ? !(Number.isInteger(after) && after >= 0 && after <= 2147483647) : after.length > 64) {
            throw new RefusedNamesQueryError('INVALID_CURSOR', 'Start again from the first page.');
        }
    }
    const found = [];
    let checked = 0;
    let more = true;
    for (let batch = 0; more && batch < MAX_BATCHES && found.length < ENOUGH; batch += 1) {
        const rows = await prisma[list.model].findMany({
            where: { ...list.where, ...(after === null ? {} : { id: { gt: after } }) },
            orderBy: { id: 'asc' },
            take: BATCH,
            select: { id: true, ...list.select },
        });
        more = rows.length === BATCH;
        checked += rows.length;
        if (rows.length) after = rows[rows.length - 1].id;

        const hits = rows.flatMap((row) => list.names(row).filter((n) => n.refusal)
            .map(({ field, name, refusal }) => ({ id: row.id, field, name, code: refusal.code, ownerId: list.owner(row) })));
        if (hits.length === 0) continue;
        const owners = new Map((await prisma.user.findMany({
            where: { id: { in: [...new Set(hits.map((h) => h.ownerId).filter(Number.isInteger))] } },
            select: { id: true, azamanId: true, username: true, displayName: true, role: true, azamanTeamRoles: { select: { role: true }, take: 1 } },
        })).map((u) => [u.id, u]));
        for (const { ownerId, ...hit } of hits) {
            const u = owners.get(ownerId);
            if (u && (u.role === 'ADMIN' || u.azamanTeamRoles.length > 0)) continue;
            found.push({ ...hit, owner: u ? { id: u.id, azamanId: u.azamanId, username: u.username, displayName: u.displayName } : null });
        }
    }
    return { kind, names: found, checked, nextCursor: more ? String(after) : null };
}

module.exports = {
    PERSON, THING, NameRefusedError, RefusedNamesQueryError, REFUSED_NAME_KINDS,
    isAzamanAccount, checkName, assertName, listRefusedNames,
};
