// services/marketplace/itemSignals.js
// =============================================================================
// What a person did with things for sale, so the feed can learn from it.
//
// One row per person and thing (ItemInterest), counted up, never a log of
// moments:
//   SEEN     it was really on their screen          (passive, sent in batches)
//   OPENED   they opened it                         (passive)
//   ASKED    they wrote to the shop about it        (passive)
//   saved    they saved it                          (their own act, confirmed)
//   hidden   they asked not to see it again         (their own act, confirmed)
// What they bought is not reported by the app: it is read from their orders.
//
// A batch is one statement and is counted once. The app names it (batchId) and
// may send it again after a lost answer.
//
// PRIVACY. "Picks for you" can be switched off (PrivacyChoice.personalFeed):
// then nothing passive is stored, what was stored is forgotten, and the feed
// uses none of it. Saved and hidden things stay, because the person asked for
// them. Rows go with the account, are in its data file, and passive ones end
// after KEEP_DAYS. Nothing here is logged or leaves Azaman.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const privacy = require('../privacyChoices');

const KINDS = Object.freeze({ SEEN: 'seen', OPENED: 'opened', ASKED: 'asked' });
const MAX_EVENTS = 100;
const MAX_PER_ITEM = 5;             // of one kind in one batch
const KEEP_DAYS = 120;
const KEEP_BATCHES_DAYS = 3;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

class SignalError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

/** Counts per thing from a batch of events. A thing is seen once per batch. */
function tally(events) {
    if (!Array.isArray(events) || events.length === 0) throw new SignalError(400, 'NO_EVENTS', 'Send at least one event.');
    if (events.length > MAX_EVENTS) throw new SignalError(400, 'TOO_MANY_EVENTS', `At most ${MAX_EVENTS} events at once.`);
    const counts = new Map();
    for (const event of events) {
        const kind = Object.hasOwn(KINDS, event?.kind) ? KINDS[event.kind] : null;
        if (!kind || typeof event.itemId !== 'string' || !ID_RE.test(event.itemId)) {
            throw new SignalError(400, 'BAD_EVENT', `Each event needs an itemId and a kind: ${Object.keys(KINDS).join(', ')}.`);
        }
        const row = counts.get(event.itemId) || { id: event.itemId, seen: 0, opened: 0, asked: 0 };
        row[kind] = Math.min(row[kind] + 1, kind === 'seen' ? 1 : MAX_PER_ITEM);
        counts.set(event.itemId, row);
    }
    return [...counts.values()];
}

/** { counted, personal }: how many things were counted, and whether counting is on. */
async function recordBatch(prisma, userId, body) {
    const batchId = body?.batchId;
    if (typeof batchId !== 'string' || !ID_RE.test(batchId)) throw new SignalError(400, 'BAD_BATCH', 'Name the batch: 1 to 64 letters, digits, - or _.');
    const counts = tally(body.events);
    if (!(await privacy.choicesOf(prisma, userId)).personalFeed) return { counted: 0, personal: false };
    // Everything in one statement: the batch is written down and counted
    // together or not at all. Things that do not exist are left out.
    const counted = await prisma.$executeRaw`
        WITH fresh AS (
            INSERT INTO "ItemSignalBatch" ("userId", "batchId", "createdAt")
            VALUES (${userId}, ${batchId}, now() AT TIME ZONE 'UTC') ON CONFLICT DO NOTHING RETURNING 1),
        sent AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(counts)}::jsonb) AS t(id text, seen int, opened int, asked int))
        INSERT INTO "ItemInterest" AS i ("userId", "productId", "businessProfileId", "seenCount", "openedCount", "askedCount",
                                         "lastSeenAt", "lastOpenedAt", "lastAskedAt", "createdAt", "updatedAt")
        SELECT ${userId}, p."id", p."businessProfileId", sent.seen, sent.opened, sent.asked,
               CASE WHEN sent.seen > 0 THEN t.now END, CASE WHEN sent.opened > 0 THEN t.now END, CASE WHEN sent.asked > 0 THEN t.now END, t.now, t.now
          FROM sent JOIN "BusinessProduct" p ON p."id" = sent.id, (SELECT now() AT TIME ZONE 'UTC' AS now) t
         WHERE EXISTS (SELECT 1 FROM fresh)
         ORDER BY p."id"
        ON CONFLICT ("userId", "productId") DO UPDATE SET
            "seenCount" = least(i."seenCount" + excluded."seenCount", 10000),
            "openedCount" = least(i."openedCount" + excluded."openedCount", 10000),
            "askedCount" = least(i."askedCount" + excluded."askedCount", 10000),
            "lastSeenAt" = coalesce(excluded."lastSeenAt", i."lastSeenAt"),
            "lastOpenedAt" = coalesce(excluded."lastOpenedAt", i."lastOpenedAt"),
            "lastAskedAt" = coalesce(excluded."lastAskedAt", i."lastAskedAt"),
            "updatedAt" = excluded."updatedAt"`;
    return { counted, personal: true };
}

/**
 * Saves or hides a thing, or takes that back. Asking twice is the same as once.
 * @param mark 'savedAt' | 'hiddenAt'
 */
async function setMark(prisma, userId, itemId, mark, on) {
    if (mark !== 'savedAt' && mark !== 'hiddenAt') throw new Error('unknown mark');
    if (!ID_RE.test(String(itemId))) throw new SignalError(404, 'ITEM_NOT_FOUND', 'This item is no longer here.');
    if (!on) {
        await prisma.itemInterest.updateMany({ where: { userId, productId: itemId }, data: { [mark]: null } });
        return { [mark]: null };
    }
    const product = await prisma.businessProduct.findFirst({ where: { id: itemId, isActive: true }, select: { businessProfileId: true } });
    if (!product) throw new SignalError(404, 'ITEM_NOT_FOUND', 'This item is no longer here.');
    const column = Prisma.raw(`"${mark}"`);
    // The first time stays the time: saving again does not move it up the list.
    const [row] = await prisma.$queryRaw`
        INSERT INTO "ItemInterest" AS i ("userId", "productId", "businessProfileId", ${column}, "createdAt", "updatedAt")
        VALUES (${userId}, ${itemId}, ${product.businessProfileId}, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')
        ON CONFLICT ("userId", "productId") DO UPDATE SET ${column} = coalesce(i.${column}, excluded.${column}), "updatedAt" = excluded."updatedAt"
        RETURNING ${column} AS at`;
    return { [mark]: row.at };
}

const NOT_KEPT = Prisma.sql`"savedAt" IS NULL AND "hiddenAt" IS NULL`;

/** The person switched "Picks for you" off: everything passive goes. */
async function forgetPassive(prisma, userId) {
    await prisma.$transaction([
        prisma.$executeRaw`DELETE FROM "ItemInterest" WHERE "userId" = ${userId} AND ${NOT_KEPT}`,
        prisma.$executeRaw`UPDATE "ItemInterest" SET "seenCount" = 0, "openedCount" = 0, "askedCount" = 0,
            "lastSeenAt" = NULL, "lastOpenedAt" = NULL, "lastAskedAt" = NULL WHERE "userId" = ${userId}`,
        prisma.$executeRaw`DELETE FROM "ItemSignalBatch" WHERE "userId" = ${userId}`,
        // And the feeds made from it: the next one they open is everybody's.
        prisma.$executeRaw`DELETE FROM "BrowseSession" WHERE "userId" = ${userId}`,
    ]);
}

/** Once a day: what is old goes, and what a failed forgetPassive left behind. */
async function tidy(prisma, now = new Date()) {
    const days = (n) => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);
    const old = await prisma.itemInterest.deleteMany({ where: { updatedAt: { lt: days(KEEP_DAYS) }, savedAt: null, hiddenAt: null } });
    await prisma.itemSignalBatch.deleteMany({ where: { createdAt: { lt: days(KEEP_BATCHES_DAYS) } } });
    const off = await prisma.privacyChoice.findMany({
        where: { personalFeed: false, user: { itemInterests: { some: { OR: [{ seenCount: { gt: 0 } }, { openedCount: { gt: 0 } }, { askedCount: { gt: 0 } }] } } } },
        select: { userId: true }, take: 1000,
    });
    for (const { userId } of off) await forgetPassive(prisma, userId);
    return { old: old.count, off: off.length };
}

module.exports = { recordBatch, setMark, forgetPassive, tidy, SignalError, KINDS, MAX_EVENTS, KEEP_DAYS, _internal: { tally } };
