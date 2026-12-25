// services/marketplace/ranking/rankedList.js
// =============================================================================
// The ranked beginning of a feed: worked out once when a person opens it, kept
// for as long as they may scroll (BrowseSession), and read a page at a time. So
// scrolling neither repeats nor skips a thing, whatever sells out meanwhile and
// whatever the person does, and every thing in it can say why it is there.
//
// Two kinds:
//   their own    for somebody whose acts there is something to learn from
//   shared       for everybody else: signed out, new, or "Picks for you" off.
//                Popular, new, near and hardly seen things, the same list for
//                everybody in the same view for an hour, so it is made once.
//
// With no figures yet (ItemFigures is filled in the background) there is no
// list, and the feed is the general order (browseOrder.js).
// =============================================================================
'use strict';

const crypto = require('crypto');
const privacy = require('../../privacyChoices');
const { VERSION, PARTS, MIX, WEIGHTS } = require('./weights');
const { factsOf, gather } = require('./gather');
const { profileOf, partsOf, scoreOf, isStarting, mix, reasonOf } = require('./score');

const HOUR = 60 * 60 * 1000;
const KEEP_MS = 24 * HOUR;
const KEEP_EACH = 4;                // newest lists of one person
const EMPTY = Object.freeze({ id: '', rows: [] });

// Kept small: parts are whole hundredths, in the order of `parts`.
const pack = (picked) => ({
    v: VERSION, parts: PARTS,
    items: picked.map((t) => [t.id, t.shopId, ...PARTS.map((p) => Math.round(t.parts[p] * 100))]),
});
function unpack(row) {
    const { parts: names, items } = row.ranked;
    return {
        id: row.id,
        rows: items.map(([id, shopId, ...values]) => {
            const parts = Object.fromEntries(names.map((name, i) => [name, values[i] / 100]));
            // Following a shop is the only thing that makes this part whole.
            return { id, shopId, far: parts.near === 1 ? 0 : 1, parts, reason: reasonOf(parts, { followed: parts.shop === 1 }) };
        }),
    };
}

// ─── lists read lately ───────────────────────────────────────────────────────
// Only a memory of rows that never change; any server can read them again.
const REMEMBER = 100;
const remembered = new Map();       // id -> { list, userId, view }
function remember(row) {
    const entry = { list: unpack(row), userId: row.userId, view: row.view, expiresAt: row.expiresAt.getTime() };
    remembered.delete(row.id);
    remembered.set(row.id, entry);
    if (remembered.size > REMEMBER) remembered.delete(remembered.keys().next().value);
    return entry;
}

/** A list by its id, or null when it is over, another view's, or somebody else's. */
async function readList(prisma, id, { view, viewerId = null, now }) {
    if (id === '') return EMPTY;
    let entry = remembered.get(id);
    if (!entry) {
        const row = await prisma.browseSession.findUnique({ where: { id } });
        if (row) entry = remember(row);
    }
    if (!entry || entry.view !== view || entry.expiresAt <= now.getTime()) return null;
    return entry.userId === null || entry.userId === viewerId ? entry.list : null;
}

// ─── making one ──────────────────────────────────────────────────────────────

const NOTHING = Object.freeze({ interests: [], bought: [], follows: [] });

async function rank(prisma, { category, within, nearCity, viewerId, facts, seed, now }) {
    const profile = profileOf(facts, now);
    const things = await gather(prisma, { category, within, nearCity, viewerId, profile, facts, seed, now });
    return mix(things.map((thing) => {
        const parts = partsOf(thing, profile, { now, seed, category });
        return { ...thing, parts, score: scoreOf(parts), starting: isStarting(thing, now) };
    }), { size: MIX.size, seed });
}

const expiry = (now) => new Date(now.getTime() + KEEP_MS);

async function sharedList(prisma, { view, now, ...rest }) {
    const hour = Math.floor(now.getTime() / HOUR);
    const id = `all-${crypto.createHash('sha256').update(JSON.stringify([VERSION, view, hour])).digest('base64url').slice(0, 32)}`;
    const there = await readList(prisma, id, { view, now });
    if (there) return there;
    const picked = await rank(prisma, { ...rest, viewerId: null, facts: NOTHING, seed: hour, now });
    if (picked.length === 0) return EMPTY;
    // Two servers may make it at once: the first one written is the one used.
    await prisma.browseSession.createMany({ data: [{ id, view, ranked: pack(picked), createdAt: now, expiresAt: expiry(now) }], skipDuplicates: true });
    return remember(await prisma.browseSession.findUniqueOrThrow({ where: { id } })).list;
}

/** The list a person's feed begins with. `rows` is empty when there are no figures. */
async function startList(prisma, { view, category, within, nearCity, viewerId = null, now }) {
    const shared = () => sharedList(prisma, { view, category, within, nearCity, now });
    if (!viewerId || !(await privacy.choicesOf(prisma, viewerId)).personalFeed) return shared();
    const facts = await factsOf(prisma, viewerId, category);
    if (!facts.interests.length && !facts.bought.length && !facts.follows.length) return shared();
    const id = crypto.randomBytes(18).toString('base64url');
    const picked = await rank(prisma, { category, within, nearCity, viewerId, facts, seed: crypto.randomInt(2 ** 31), now });
    if (picked.length === 0) return EMPTY;
    const row = { id, userId: viewerId, view, ranked: pack(picked), createdAt: now, expiresAt: expiry(now) };
    await prisma.$transaction([
        prisma.browseSession.create({ data: row }),
        prisma.$executeRaw`DELETE FROM "BrowseSession" WHERE "userId" = ${viewerId} AND "id" NOT IN (
            SELECT "id" FROM "BrowseSession" WHERE "userId" = ${viewerId} ORDER BY "createdAt" DESC, "id" LIMIT ${KEEP_EACH})`,
    ]);
    return remember(row).list;
}

/**
 * Why a thing is where it is in a feed: its place, its score, and every part
 * with what it added. For tests and support; no route answers it.
 */
async function explain(prisma, listId, itemId) {
    const row = await prisma.browseSession.findUnique({ where: { id: listId } });
    const { rows } = row ? unpack(row) : EMPTY;
    const at = rows.findIndex((r) => r.id === itemId);
    if (at < 0) return null;
    const { parts, reason } = rows[at];
    return {
        version: row.ranked.v, place: at + 1, of: rows.length, reason,
        score: Number(scoreOf(parts).toFixed(3)),
        parts: Object.fromEntries(PARTS.map((p) => [p, { value: parts[p] ?? 0, added: Number((WEIGHTS[p] * (parts[p] ?? 0)).toFixed(3)) }])),
    };
}

const deleteOld = (prisma, now = new Date()) => prisma.browseSession.deleteMany({ where: { expiresAt: { lt: now } } });

module.exports = { startList, sharedList, readList, explain, deleteOld, forget: () => remembered.clear(), KEEP_MS, _internal: { pack, unpack } };
