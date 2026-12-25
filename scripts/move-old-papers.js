#!/usr/bin/env node
'use strict';
// scripts/move-old-papers.js
// =============================================================================
// Gives every identity and business paper whose row holds a web address a place
// in the private store (services/privatePapers.js).
//
//   node scripts/move-old-papers.js                       count only
//   node scripts/move-old-papers.js --write --limit=20    move at most 20
//   node scripts/move-old-papers.js --originals           count the files left behind
//   node scripts/move-old-papers.js --originals --write   remove those files
//
// Nothing calls it: a person runs it, after rehearsing it on a copy of the
// database AND a second picture store account (never one without the other:
// live rows would keep naming files the rehearsal removed). Without
// --write it changes nothing and asks the store for nothing but a listing.
//
// Moving: the store copies the file, then the row is changed to the copy, and
// only if it still names the old file. A paper opens for its owner and the
// reviewer before, during and after. Stopping half way is safe, and running it
// again goes on with what is left.
//
// Removing is a step of its own and cannot be undone. It empties the folders of
// papers and keeps every file a row still names, and everything younger than a day.
//
// It prints counts and record names, never an address.
// =============================================================================

const { copyToPrivate, readName, PAPER_FOLDERS, PaperError } = require('../services/privatePapers');
const { inOurStore } = require('../services/ourMedia');

const LIMIT_DEFAULT = 100;
const LIMIT_MAX = 1000;
const ROWS_AT_ONCE = 200;
const YOUNG_MS = 24 * 60 * 60 * 1000;

// Every column that holds a paper, and how its record is called.
const PLACES = [
    { model: 'vendorApplication', person: (row) => row.userId, also: { userId: true }, columns: {
        idImageFront: (id) => `application:${id}:front`, idImageBack: (id) => `application:${id}:back`,
        selfieWithId: (id) => `application:${id}:selfie`, proofOfAddress: (id) => `application:${id}:address`,
    } },
    { model: 'businessVerificationDocument', person: (row) => row.businessProfile?.userId, also: { businessProfile: { select: { userId: true } } }, columns: {
        documentUrl: (id) => `business:${id}`,
    } },
    { model: 'user', person: (row) => row.id, also: {}, columns: {
        idImageFront: (id) => `user:${id}:front`, idImageBack: (id) => `user:${id}:back`, proofOfResidencyUrl: (id) => `residency:${id}`,
    } },
];

/** Every paper named by a row: { model, id, column, value, personId, record }. */
async function* papersIn(prisma) {
    for (const { model, person, also, columns } of PLACES) {
        const names = Object.keys(columns);
        const filled = names.includes('documentUrl') ? {} : { OR: names.map((column) => ({ [column]: { not: null } })) };
        let last;
        for (;;) {
            const rows = await prisma[model].findMany({
                where: { ...filled, ...(last === undefined ? {} : { id: { gt: last } }) }, orderBy: { id: 'asc' }, take: ROWS_AT_ONCE,
                select: { id: true, ...also, ...Object.fromEntries(names.map((column) => [column, true])) },
            });
            if (rows.length === 0) break;
            for (const row of rows) {
                for (const column of names) {
                    if (row[column]) yield { model, id: row.id, column, value: row[column], personId: person(row), record: columns[column](row.id) };
                }
            }
            last = rows.at(-1).id;
        }
    }
}

/** @returns { alreadyPrivate, toMove, elsewhere, moved, failed, changed, records } */
async function moveOldPapers({ prisma, write = false, limit = LIMIT_DEFAULT, copy = copyToPrivate, log = () => {} }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) throw new Error(`limit must be between 1 and ${LIMIT_MAX}`);
    const count = { alreadyPrivate: 0, toMove: 0, elsewhere: 0, moved: 0, failed: 0, changed: 0, records: { elsewhere: [], failed: [] } };
    for await (const paper of papersIn(prisma)) {
        if (readName(paper.value)) { count.alreadyPrivate += 1; continue; }
        const ours = inOurStore(paper.value);
        if (!ours || ours.resourceType === 'video' || !paper.personId) {
            count.elsewhere += 1;
            count.records.elsewhere.push(paper.record);
            continue;
        }
        count.toMove += 1;
        if (!write || count.moved + count.failed + count.changed >= limit) continue;
        let name;
        try {
            name = await copy(paper.value, paper.personId);
        } catch (err) {
            // The store has no settings: nothing else would work either.
            if (err instanceof PaperError && err.code === 'PAPERS_NOT_SET_UP') throw err;
            count.failed += 1;
            count.records.failed.push(paper.record);
            continue;
        }
        const { count: rows } = await prisma[paper.model].updateMany({ where: { id: paper.id, [paper.column]: paper.value }, data: { [paper.column]: name } });
        if (rows === 1) { count.moved += 1; log(`moved ${paper.record}`); } else count.changed += 1;
    }
    return count;
}

/**
 * @param list    async (folder, resourceType) => [{ public_id, created_at }]
 * @param remove  async (publicId, resourceType) => void
 * @returns { found, named, young, left, removed }
 */
async function removeOriginals({ prisma, list, remove, write = false, now = Date.now(), log = () => {} }) {
    const count = { found: 0, named: 0, young: 0, left: 0, removed: 0 };
    const files = [];
    for (const folder of PAPER_FOLDERS) {
        for (const type of ['image', 'raw']) for (const file of await list(folder, type)) files.push({ ...file, type });
    }
    // Read after the listing: a paper sent in between is then seen as named.
    const named = new Set();
    for await (const paper of papersIn(prisma)) {
        const ours = inOurStore(paper.value);
        if (ours) named.add(`${ours.resourceType}:${ours.publicId}`);
    }
    for (const file of files) {
        count.found += 1;
        if (named.has(`${file.type}:${file.public_id}`)) { count.named += 1; continue; }
        // Also kept when its age is not known.
        if (!(now - Date.parse(file.created_at) > YOUNG_MS)) { count.young += 1; continue; }
        if (!write) { count.left += 1; continue; }
        await remove(file.public_id, file.type);
        count.removed += 1;
        if (count.removed % 50 === 0) log(`removed ${count.removed}`);
    }
    return count;
}

async function main(args) {
    const known = /^--(write|originals|limit=\d+)$/;
    const wrong = args.find((arg) => !known.test(arg));
    if (wrong) throw new Error(`unknown option ${wrong}`);
    const write = args.includes('--write');
    const limit = Number((args.find((arg) => arg.startsWith('--limit=')) || `--limit=${LIMIT_DEFAULT}`).split('=')[1]);
    require('dotenv').config();
    const { PrismaClient } = require('@prisma/client');
    const store = require('../services/cloudinaryService');
    if (!store.canKeepPrivately()) throw new Error('CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET must all be set.');
    const prisma = new PrismaClient();
    const log = (line) => console.log(line);
    try {
        let result;
        if (args.includes('--originals')) {
            const cloudinary = require('cloudinary').v2;
            const list = async (prefix, type) => {
                const all = [];
                let next;
                do {
                    const page = await cloudinary.api.resources({ type: 'upload', resource_type: type, prefix, max_results: 500, next_cursor: next });
                    all.push(...page.resources);
                    next = page.next_cursor;
                } while (next);
                return all;
            };
            const remove = async (publicId, type) => {
                const { result: said } = await cloudinary.uploader.destroy(publicId, { resource_type: type, invalidate: true });
                if (said !== 'ok' && said !== 'not found') throw new Error(`the store did not remove a file: ${said}`);
            };
            result = await removeOriginals({ prisma, list, remove, write, log });
        } else {
            result = await moveOldPapers({ prisma, write, limit, log });
        }
        console.log(JSON.stringify(result, null, 2));
        console.log(write ? 'Done.' : 'Nothing was changed. Add --write to do it.');
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then(() => process.exit(0), (err) => { console.error(err.message); process.exit(1); });
}

module.exports = { moveOldPapers, removeOriginals, main };
