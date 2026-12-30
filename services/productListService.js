'use strict';

// =============================================================================
// The business's own list of products, or dishes, as its people look for them:
// a word (name, SKU or barcode), a section, a branch, and the marks HIDDEN,
// SOLD_OUT, LOW and NO_PICTURE. Every row carries its picture and its marks
// (services/productWorkView).
//
// The marks are written once in SQL here and must say what productStockDisplay
// says: sold out is "marked so" or counted at zero, low is counted, above zero and
// at or under the level to warn at (DEFAULT_LOW_STOCK_AT when none was set).
// =============================================================================

const { Prisma } = require('@prisma/client');
const { DEFAULT_LOW_STOCK_AT } = require('./productStockDisplay');
const { attachGhsPrices } = require('./businessProductService');
const { WITH, rowView, tillView, photoView } = require('./productWorkView');

const MARKS = Object.freeze({
    HIDDEN: Prisma.sql`NOT p."isActive"`,
    SHOWN: Prisma.sql`p."isActive"`,
    SOLD_OUT: Prisma.sql`(NOT p."isAvailable" OR COALESCE(p."stockQty"<=0,false))`,
    LOW: Prisma.sql`COALESCE(p."stockQty">0 AND p."stockQty"<=COALESCE(p."lowStockThreshold",${DEFAULT_LOW_STOCK_AT}::int),false)`,
    NO_PICTURE: Prisma.sql`(CASE WHEN jsonb_typeof(p."imageUrls")='array' THEN jsonb_array_length(p."imageUrls")=0 ELSE true END)`,
});
const PHOTO_MARKS = Object.freeze(['HIDDEN', 'SHOWN', 'NO_PICTURE']);
const NO_SECTION = 'none';

const refuse = (code, message) => { throw Object.assign(new Error(message), { status: 400, code }); };
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** "LOW" or "HIDDEN,NO_PICTURE"; all of them must fit. */
function marksFrom(raw, allowed) {
    const marks = text(raw, 100).toUpperCase().split(',').map((mark) => mark.trim()).filter(Boolean);
    if (marks.some((mark) => !allowed.includes(mark))) refuse('MARK_UNKNOWN', `Choose from ${allowed.join(', ')}.`);
    return marks;
}

/**
 * photoOnly: for somebody who only makes the pictures. view 'TILL': what is on the
 * shelf, for selling.
 * query: { q, sectionId ('none': in no section), branchId, marks, limit, cursor }
 */
async function listForWork(prisma, { businessProfileId, query = {}, photoOnly = false, view = null }) {
    const forTill = view === 'TILL';
    const take = Math.min(Math.max(parseInt(query.limit, 10) || 30, 1), 100);
    const word = text(query.q, 100);
    const section = text(query.sectionId, 64);
    const branch = text(query.branchId, 64);
    const cursor = text(query.cursor, 64);
    const marks = marksFrom(query.marks, photoOnly ? PHOTO_MARKS : Object.keys(MARKS));

    // What the counts are of: the search as it is, whatever marks are chosen.
    const found = [Prisma.sql`p."businessProfileId"=${businessProfileId}`, ...(forTill ? [MARKS.SHOWN] : [])];
    if (word) {
        const like = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
        found.push(photoOnly ? Prisma.sql`p.name ILIKE ${like}` : Prisma.sql`(p.name ILIKE ${like} OR p.sku ILIKE ${like} OR p.barcode ILIKE ${like})`);
    }
    if (section) found.push(section === NO_SECTION ? Prisma.sql`p."catalogSectionId" IS NULL` : Prisma.sql`p."catalogSectionId"=${section}`);
    if (branch) found.push(Prisma.sql`(p."locationId" IS NULL OR p."locationId"=${branch})`);

    const page = [...found, ...marks.map((mark) => MARKS[mark])];
    if (cursor) {
        if (!await prisma.businessProduct.count({ where: { id: cursor, businessProfileId } })) refuse('PAGE_NOT_FOUND', 'Start the list again.');
        page.push(Prisma.sql`(p."createdAt",p.id)<(SELECT c."createdAt",c.id FROM "BusinessProduct" c WHERE c.id=${cursor})`);
    }
    const all = (parts) => Prisma.join(parts, ' AND ');
    const [ids, [counts]] = await Promise.all([
        prisma.$queryRaw`SELECT p.id FROM "BusinessProduct" p WHERE ${all(page)} ORDER BY p."createdAt" DESC,p.id DESC LIMIT ${take + 1}::int`,
        prisma.$queryRaw`SELECT COUNT(*)::int AS "all",COUNT(*) FILTER (WHERE ${MARKS.HIDDEN})::int AS hidden,COUNT(*) FILTER (WHERE ${MARKS.SOLD_OUT})::int AS "soldOut",
            COUNT(*) FILTER (WHERE ${MARKS.LOW})::int AS low,COUNT(*) FILTER (WHERE ${MARKS.NO_PICTURE})::int AS "noPicture"
            FROM "BusinessProduct" p WHERE ${all(found)}`,
    ]);
    const shown = ids.slice(0, take).map((row) => row.id);
    // An item can be moved between branches while this page is being built.
    const rows = await prisma.businessProduct.findMany({
        where: { id: { in: shown }, businessProfileId, ...(branch ? { OR: [{ locationId: null }, { locationId: branch }] } : {}) },
        include: WITH,
    });
    await attachGhsPrices(prisma, rows);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
        products: shown.filter((id) => byId.has(id)).map((id) => (photoOnly ? photoView : forTill ? tillView : rowView)(byId.get(id))),
        counts: photoOnly ? { all: counts.all, hidden: counts.hidden, noPicture: counts.noPicture } : counts,
        nextCursor: ids.length > take ? shown[shown.length - 1] : null,
    };
}

module.exports = { listForWork };
