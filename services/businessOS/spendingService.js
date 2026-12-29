// services/businessOS/spendingService.js
// =============================================================================
// What a business spent: written down by hand, with a photograph of the paper,
// beside what Azaman wrote itself (wages, goods bought, money given back). And
// one month in three figures: in, out and what is left.
//
// The books are BusinessLedgerEntry and stay append-only. An expense by hand is
// an ordinary entry there (sourceType MANUAL, in cedis). What the books have no
// place for is in BusinessExpenseNote beside it: who wrote it, the photograph,
// and the localId that makes a second try the same expense and not another one.
//
// Taking one back writes the opposite entry; the first one stays and is shown
// as taken back. Only what was written by hand can be taken back here: a wage
// or a refund is put right where it happened.
//
// Cedis only. Rows kept in USDC are counted in notInCedis, never converted.
// Months and days are Ghana's, which are UTC's.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const { audit } = require('../../utils/audit');
const { seal, read } = require('../externalPaymentStore');
const { BusinessLedgerService } = require('./businessLedgerService');

const MAX_PAGE = 100;
const MAX_NOTE = 200;
const LOCAL_ID = /^[A-Za-z0-9_-]{8,64}$/;

// What money goes to, in the order a person is asked. `type` is the books'
// own word (LedgerEntryType).
const KINDS = Object.freeze([
    { key: 'GOODS', name: 'Goods and supplies', type: 'SUPPLIES' },
    { key: 'TRANSPORT', name: 'Transport and fuel', type: 'EXPENSE' },
    { key: 'LIGHT_WATER', name: 'Light, water and internet', type: 'UTILITIES' },
    { key: 'RENT', name: 'Rent', type: 'RENT' },
    { key: 'REPAIRS', name: 'Repairs', type: 'MAINTENANCE' },
    { key: 'WAGES', name: 'Wages', type: 'PAYROLL' },
    { key: 'TAX', name: 'Tax and licences', type: 'TAX' },
    { key: 'OTHER', name: 'Something else', type: 'OTHER' },
]);

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const notThere = () => fail(404, 'EXPENSE_NOT_FOUND', 'This expense is not there any more.');
const zero = () => new Prisma.Decimal(0);
const nameOf = (person) => person?.displayName?.trim() || person?.username || null;

// What the program calls the same thing in its own words.
const SAME = Object.freeze({ SUPPLIES: 'Goods and supplies', 'Salary Payment': 'Wages', CUSTOMER_REFUND: 'Given back to customers' });

/** A category as words: the program writes some as codes. */
const words = (category) => SAME[category] || (/^[A-Z][A-Z_]+$/.test(category)
    ? category.charAt(0) + category.slice(1).toLowerCase().replace(/_/g, ' ')
    : category);

// ── One month ───────────────────────────────────────────────────────────────

function monthOf(value, now) {
    const text = value === undefined || value === '' ? now.toISOString().slice(0, 7) : value;
    const start = typeof text === 'string' && /^2\d{3}-(0[1-9]|1[0-2])$/.test(text) ? new Date(`${text}-01T00:00:00.000Z`) : null;
    if (!start) throw fail(400, 'INVALID_MONTH', 'The month must be written YYYY-MM, e.g. 2026-12.');
    if (start > now) throw fail(400, 'FUTURE_MONTH', 'That month has not started yet.');
    return { text, start, end: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) };
}

const cediRows = (businessProfileId, from, to) => ({
    businessProfileId, currency: 'GHS', amountGhs: { not: null }, createdAt: { gte: from, lt: to },
});

async function inAndOut(prisma, businessProfileId, from, to) {
    const groups = await prisma.businessLedgerEntry.groupBy({
        by: ['type', 'category'], where: cediRows(businessProfileId, from, to), _sum: { amountGhs: true },
    });
    const sum = (list) => list.reduce((all, g) => all.plus(g._sum.amountGhs || 0), zero());
    const income = sum(groups.filter((g) => g.type === 'INCOME'));
    const spent = groups.filter((g) => g.type !== 'INCOME');
    const out = sum(spent).negated();
    const byName = new Map();
    for (const g of spent) {
        const name = words(g.category);
        byName.set(name, (byName.get(name) || zero()).minus(g._sum.amountGhs || 0));
    }
    return {
        any: groups.length > 0,
        figures: { inGhs: income.toFixed(2), outGhs: out.toFixed(2), leftGhs: income.minus(out).toFixed(2) },
        // GROUP BY has no stable row order. Break ties after merging category aliases.
        spentOn: [...byName].filter(([, v]) => !v.isZero())
            .sort(([left, a], [right, b]) => b.comparedTo(a) || left.localeCompare(right, 'en'))
            .map(([name, v]) => ({ name, amountGhs: v.toFixed(2) })),
    };
}

/**
 * One month: in, out, left, and what it went to. Beside it the month before,
 * up to the same moment while this one still runs.
 */
async function getMonth(prisma, { businessProfileId, joinedAt = null, month, now = new Date() }) {
    const { text, start, end } = monthOf(month, now);
    const inProgress = end > now;
    const beforeStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1));
    // The 31st stands beside the whole of a shorter month.
    const until = inProgress ? new Date(Math.min(start.getTime(), beforeStart.getTime() + (now - start))) : start;
    const [mine, before, notInCedis] = await Promise.all([
        inAndOut(prisma, businessProfileId, start, end),
        inAndOut(prisma, businessProfileId, beforeStart, until),
        prisma.businessLedgerEntry.count({
            where: { businessProfileId, OR: [{ currency: null }, { currency: { not: 'GHS' } }], createdAt: { gte: start, lt: end } },
        }),
    ]);
    // Before the business existed there was nothing to measure: null, not "0.00".
    const known = (part, ended) => (part.any || !joinedAt || new Date(joinedAt) < ended
        ? part.figures : { inGhs: null, outGhs: null, leftGhs: null });
    return {
        month: text, inProgress, asOf: now.toISOString(), currency: 'GHS',
        ...known(mine, end),
        before: { month: beforeStart.toISOString().slice(0, 7), until: until.toISOString(), ...known(before, until) },
        spentOn: mine.spentOn,
        notInCedis,
    };
}

// ── The list ────────────────────────────────────────────────────────────────

const ROW = Object.freeze({
    id: true, type: true, category: true, description: true, amountGhs: true, sourceType: true, createdAt: true,
    note: { select: { writtenBy: true, photoAt: true } },
});

async function dress(prisma, rows) {
    const ids = rows.map((r) => r.id);
    const [backs, people] = await Promise.all([
        ids.length ? prisma.businessLedgerEntry.findMany({ where: { reversalOfId: { in: ids } }, select: { reversalOfId: true } }) : [],
        prisma.user.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.note?.writtenBy).filter(Boolean))] } },
            select: { id: true, username: true, displayName: true },
        }),
    ]);
    const takenBack = new Set(backs.map((b) => b.reversalOfId));
    const names = new Map(people.map((p) => [p.id, nameOf(p)]));
    return rows.map((r) => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        name: words(r.category),
        // The words somebody wrote, when they say more than the kind.
        note: r.description === r.category ? null : r.description,
        amountGhs: new Prisma.Decimal(r.amountGhs).negated().toFixed(2),
        byHand: r.sourceType === 'MANUAL',
        by: names.get(r.note?.writtenBy) ?? null,
        hasPhoto: Boolean(r.note?.photoAt),
        takenBack: takenBack.has(r.id),
    }));
}

/** Rows of the books as the web lists them, with who wrote each one and whether its paper is kept. */
async function withPapers(prisma, businessProfileId, entries) {
    const notes = entries.length ? await prisma.businessExpenseNote.findMany({
        where: { businessProfileId, entryId: { in: entries.map((e) => e.id) } }, select: { entryId: true, writtenBy: true, photoAt: true },
    }) : [];
    if (notes.length === 0) return entries.map((e) => ({ ...e, hasPhoto: false, by: null }));
    const people = await prisma.user.findMany({
        where: { id: { in: [...new Set(notes.map((n) => n.writtenBy).filter(Boolean))] } }, select: { id: true, username: true, displayName: true },
    });
    const names = new Map(people.map((p) => [p.id, nameOf(p)]));
    const of = new Map(notes.map((n) => [n.entryId, n]));
    return entries.map((e) => ({ ...e, hasPhoto: Boolean(of.get(e.id)?.photoAt), by: names.get(of.get(e.id)?.writtenBy) ?? null }));
}

/** What went out in a month, newest first; `after` is the last id of the page before. */
async function listSpending(prisma, { businessProfileId, month, after, limit, now = new Date() }) {
    const { start, end } = monthOf(month, now);
    const take = limit === undefined || limit === '' ? 40 : Number(limit);
    if (!(Number.isInteger(take) && take >= 1 && take <= MAX_PAGE)) throw fail(400, 'INVALID_LIMIT', `limit is 1 to ${MAX_PAGE}.`);
    const where = { ...cediRows(businessProfileId, start, end), type: { not: 'INCOME' }, reversalOfId: null };
    if (after && !(await prisma.businessLedgerEntry.findFirst({ where: { id: String(after), businessProfileId }, select: { id: true } }))) {
        throw notThere();
    }
    const rows = await prisma.businessLedgerEntry.findMany({
        where, select: ROW, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: take + 1,
        ...(after ? { cursor: { id: String(after) }, skip: 1 } : {}),
    });
    return { spending: await dress(prisma, rows.slice(0, take)), more: rows.length > take };
}

// ── Writing one down ────────────────────────────────────────────────────────

function whenOf(value, now) {
    const today = now.toISOString().slice(0, 10);
    if (value === undefined || value === null || value === '' || value === today) return now;
    const day = typeof value === 'string' && /^2\d{3}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00.000Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) {
        throw fail(400, 'INVALID_DATE', 'The date must be a real day written YYYY-MM-DD.');
    }
    if (value > today) throw fail(400, 'FUTURE_DATE', 'That day has not come yet.');
    return day;
}

/** body: { amountGhs, kind, note?, date?, localId } */
async function writeDown(prisma, { businessProfileId, actor, body = {}, ip = null, now = new Date() }) {
    const kind = KINDS.find((k) => k.key === body.kind);
    if (!kind) throw fail(400, 'KIND_INVALID', 'Choose what the money went to.');
    if (typeof body.localId !== 'string' || !LOCAL_ID.test(body.localId)) throw fail(400, 'LOCAL_ID_INVALID', 'Try again from the beginning.');
    const text = body.note === undefined || body.note === null ? '' : body.note;
    if (typeof text !== 'string' || text.trim().length > MAX_NOTE) throw fail(400, 'NOTE_INVALID', `The note can have at most ${MAX_NOTE} letters.`);
    if (kind.key === 'OTHER' && !text.trim()) throw fail(400, 'NOTE_REQUIRED', 'Say what it was for.');
    const at = whenOf(body.date, now);
    const which = { businessProfileId_localId: { businessProfileId, localId: body.localId } };
    const known = async () => {
        const note = await prisma.businessExpenseNote.findUnique({ where: which, select: { entry: { select: ROW } } });
        return note && { expense: (await dress(prisma, [note.entry]))[0], repeated: true };
    };
    const first = await known();
    if (first) return first;
    try {
        const entry = await prisma.$transaction(async (tx) => {
            const written = await new BusinessLedgerService(tx).createEntry({
                businessProfileId, type: kind.type, category: kind.name, description: text.trim() || kind.name,
                currency: 'GHS', amountGhs: body.amountGhs, sourceType: 'MANUAL', entryDate: at,
            });
            await tx.businessExpenseNote.create({ data: { entryId: written.id, businessProfileId, localId: body.localId, writtenBy: actor.id } });
            await audit(tx, {
                actorId: actor.id, actorName: actor.name, action: 'EXPENSE_WRITTEN', targetType: 'LEDGER_ENTRY', targetId: written.id,
                metadata: { amountGhs: new Prisma.Decimal(written.amountGhs).abs().toFixed(2), kind: kind.name, businessProfileId, _bizAudit: true }, ipAddress: ip,
            }, { throwOnError: true });
            return tx.businessLedgerEntry.findUnique({ where: { id: written.id }, select: ROW });
        });
        return { expense: (await dress(prisma, [entry]))[0], repeated: false };
    } catch (err) {
        // The same try arrived twice at once: the other one wrote it.
        const again = err.code === 'P2002' ? await known() : null;
        if (again) return again;
        if (err.status && !err.statusCode) err.statusCode = err.status;
        throw err;
    }
}

/** An expense of this business that was written by hand, or a refusal. */
async function byHand(db, { businessProfileId, id }) {
    const entry = await db.businessLedgerEntry.findFirst({
        where: { id: String(id), businessProfileId, type: { not: 'INCOME' }, reversalOfId: null }, select: { ...ROW, currency: true },
    });
    if (!entry) throw notThere();
    if (entry.sourceType !== 'MANUAL') throw fail(409, 'NOT_BY_HAND', 'Azaman wrote this one. It is put right where it happened.');
    return entry;
}

async function takeBack(prisma, { businessProfileId, id, actor, ip = null }) {
    const entry = await byHand(prisma, { businessProfileId, id });
    try {
        await new BusinessLedgerService(prisma).createReversalEntry({ businessProfileId, entryId: entry.id, reason: 'Taken back' });
    } catch (err) {
        // Asked twice: it is taken back, which is what was asked.
        if (err.code !== 'ALREADY_REVERSED') { err.statusCode = err.statusCode || err.status; throw err; }
        return { id: entry.id, takenBack: true };
    }
    await audit(prisma, {
        actorId: actor.id, actorName: actor.name, action: 'EXPENSE_TAKEN_BACK', targetType: 'LEDGER_ENTRY', targetId: entry.id,
        metadata: { amountGhs: entry.amountGhs === null ? null : new Prisma.Decimal(entry.amountGhs).abs().toFixed(2), kind: entry.category, businessProfileId, _bizAudit: true }, ipAddress: ip,
    });
    return { id: entry.id, takenBack: true };
}

// ── The photograph ──────────────────────────────────────────────────────────
// Sealed in the database, never at a public address: a receipt carries a
// supplier's name, number and prices.

async function savePhoto(prisma, { businessProfileId, id, file, userId, now = new Date() }) {
    const entry = await byHand(prisma, { businessProfileId, id });
    const photo = { sealedImage: seal({ mime: file.mimetype, image: file.buffer.toString('base64') }), photoBy: userId, photoAt: now };
    await prisma.businessExpenseNote.upsert({
        where: { entryId: entry.id },
        // Written on the web before there were photographs.
        create: { entryId: entry.id, businessProfileId, localId: `entry-${entry.id}`, ...photo },
        update: photo,
    });
    return { id: entry.id, hasPhoto: true };
}

async function openPhoto(prisma, { businessProfileId, id }) {
    const note = await prisma.businessExpenseNote.findFirst({ where: { entryId: String(id), businessProfileId }, select: { sealedImage: true } });
    if (!note?.sealedImage) throw fail(404, 'NO_PHOTO', 'There is no photo of this expense.');
    const { mime, image } = read(note.sealedImage);
    return { id: String(id), mime, image };
}

module.exports = { KINDS, getMonth, listSpending, withPapers, writeDown, takeBack, savePhoto, openPhoto };
