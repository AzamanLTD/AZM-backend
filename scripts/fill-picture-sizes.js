#!/usr/bin/env node
'use strict';
// scripts/fill-picture-sizes.js
// =============================================================================
// Fills in the size of product pictures uploaded before sizes were kept
// (services/pictureInfo.js). Until it has run, those pictures are answered as
// unknown and apps show them as squares, which is correct and safe.
//
// It asks the picture store what it already knows about its own files (its
// admin listing, 100 pictures a request). No picture is downloaded, changed or
// uploaded again, and no product is touched: the only thing written is new rows
// in PictureInfo. Pictures kept anywhere else are counted and left alone.
//
//   node scripts/fill-picture-sizes.js                  count only, write nothing
//   node scripts/fill-picture-sizes.js --write          fill at most 500 pictures
//   node scripts/fill-picture-sizes.js --write --limit=2000 --after=<product id>
//
// Safe to stop and to run again: a picture that has a row is skipped, and it
// prints the --after to go on from. A person runs it; nothing calls it.
//
// The store does not say the main colour in this listing, so color stays
// unknown. A photo stored on its side is reported as stored; the few of those
// keep the wrong shape until the picture is uploaded again.
// =============================================================================

const { pictureUrls, cleanInfo } = require('../services/pictureInfo');

const LIMIT_DEFAULT = 500;
const LIMIT_MAX = 2000;
const STORE_BATCH = 100;            // the most the store answers in one request
const PRODUCTS_AT_ONCE = 200;
const PAUSE_MS = 1000;              // the store allows a set number of requests an hour

/** The store's own name for a picture, or null when the address is not one of its originals. */
function publicIdOf(url, cloudName) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com' || !cloudName) return null;
    // /<cloud>/image/upload/v123/<folders>/<name>.<ext>; anything between
    // "upload" and "v123" is a changed copy with another size.
    const match = /^\/([^/]+)\/image\/upload\/v\d+\/(.+)\.[A-Za-z0-9]+$/.exec(decodeURIComponent(parsed.pathname));
    return match && match[1] === cloudName ? match[2] : null;
}

/**
 * @param lookup  async (publicIds: string[]) => [{ public_id, width, height }]
 * @returns counts, and `after` to go on from (null when every product was read)
 */
async function fillPictureSizes({ prisma, cloudName, lookup, limit = LIMIT_DEFAULT, after = '', write = false, pause = PAUSE_MS, log = () => {} }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) throw new Error(`limit must be between 1 and ${LIMIT_MAX}`);
    const count = { products: 0, unknown: 0, elsewhere: 0, asked: 0, filled: 0, notFound: 0 };
    let last = after;
    for (;;) {
        const products = await prisma.businessProduct.findMany({
            where: { isActive: true, id: { gt: last } }, orderBy: { id: 'asc' }, take: PRODUCTS_AT_ONCE, select: { id: true, imageUrls: true },
        });
        if (products.length === 0) return { ...count, after: null };
        const urls = [...new Set(products.flatMap((p) => pictureUrls(p.imageUrls)))];
        const known = new Set((await prisma.pictureInfo.findMany({ where: { url: { in: urls } }, select: { url: true } })).map((r) => r.url));
        const missing = urls.filter((u) => !known.has(u));
        const ours = new Map(missing.map((u) => [publicIdOf(u, cloudName), u]).filter(([id]) => id));
        count.products += products.length;
        count.unknown += missing.length;
        count.elsewhere += missing.length - ours.size;
        const ids = write ? [...ours.keys()].slice(0, limit - count.asked) : [];
        for (let i = 0; i < ids.length; i += STORE_BATCH) {
            const batch = ids.slice(i, i + STORE_BATCH);
            count.asked += batch.length;
            const found = new Map((await lookup(batch)).map((r) => [r.public_id, r]));
            const rows = batch.filter((id) => found.has(id))
                .map((id) => ({ url: ours.get(id), ...cleanInfo({ ...found.get(id), color: null }) }))
                .filter((r) => r.width !== null);
            const { count: added } = await prisma.pictureInfo.createMany({ data: rows, skipDuplicates: true });
            count.filled += added;
            count.notFound += batch.length - rows.length;
            log(`${count.filled} filled, ${count.asked} asked`);
            await new Promise((resolve) => setTimeout(resolve, pause));
        }
        // Stopped inside a group of products: go on from the start of it. What
        // it filled is skipped the next time.
        if (write && ids.length < ours.size) return { ...count, after: last };
        last = products[products.length - 1].id;
    }
}

async function main() {
    const flag = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
    const { PrismaClient } = require('@prisma/client');
    const cloudinary = require('cloudinary').v2;
    const { CLOUDINARY_CLOUD_NAME: cloudName, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
    const write = process.argv.includes('--write');
    if (!cloudName || (write && (!CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET))) throw new Error('The CLOUDINARY_* settings are needed.');
    cloudinary.config({ cloud_name: cloudName, api_key: CLOUDINARY_API_KEY, api_secret: CLOUDINARY_API_SECRET });
    const prisma = new PrismaClient();
    try {
        const result = await fillPictureSizes({
            prisma, cloudName, write, after: flag('after') || '', limit: Number(flag('limit') || LIMIT_DEFAULT), log: console.log,
            lookup: async (ids) => (await cloudinary.api.resources_by_ids(ids)).resources,
        });
        console.log(write ? 'Done.' : 'Counted only; add --write to fill.', result);
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) {
    main().catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { fillPictureSizes, publicIdOf, LIMIT_MAX };
