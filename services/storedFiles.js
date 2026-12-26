// services/storedFiles.js
// =============================================================================
// What was deleted, or is past its time, really leaves.
//
//   1. A message deleted for everyone keeps its place in the chat, but a day
//      later its words, its picture and everything else it carried are blanked.
//   2. The database lists every file that a message, a story, a highlight, a
//      profile picture or a group's picture stops showing ("FileLeftover",
//      migration 20270102090000_file_leftovers). Each file on that list is taken
//      out of the picture store, unless something still shows it: the same file
//      may be in a forwarded message, a highlight or a report.
//
// Money, bill, ticket and Susu cards are records and are never blanked. What
// Azaman hid can be put back, so it is kept while it is hidden.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');
const logger = require('../src/config/logger');
const cloudinaryService = require('./cloudinaryService');
const { inOurStore } = require('./ourMedia');

const HOUR = 60 * 60 * 1000;
const KEEP_DELETED_MS = 24 * HOUR;
// A file may be on its way from one row to another (a story into a highlight).
const SETTLE_MS = 10 * 60 * 1000;
const MAX_TRIES = 10;
// An upload may wait a while before it is sent.
const KEEP_UNNAMED_MS = 48 * HOUR;
const MOST_IN_A_SWEEP = 20000;
let askedAt = 0;
const BATCH = 200;
const ORDINARY = ['TEXT', 'LINK', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'STICKER'];

// Only these are taken away by themselves. A picture of a product, a room or a
// page may be named inside a design or an old bill, and stays.
const LEAVES = /^azaman\/(stories|chat|users\/avatars|avatars)\//;

// Every column that may show a file from one of those folders. The test reads
// the schema and fails when a new column that looks like an address is neither
// here nor in NOT_SEARCHED.
const COLUMNS = {
    Message: ['mediaUrl'], DirectMessage: ['mediaUrl'], GroupMessage: ['mediaUrl'], TicketMessage: ['mediaUrl'],
    User: ['profilePictureUrl', 'idImageFront', 'idImageBack', 'proofOfResidencyUrl'],
    GroupChat: ['avatarUrl'],
    Story: ['mediaUrl'], StoryHighlight: ['coverUrl'], StoryHighlightItem: ['mediaUrl'],
    BusinessAdPost: ['mediaUrl'], BusinessShowcase: ['mediaUrl', 'thumbnailUrl'],
    BusinessProfile: ['logoUrl', 'coverPhotoUrl'], BusinessVerificationDocument: ['documentUrl'],
    CatalogSection: ['imageUrl'], TransitVehicle: ['imageUrl', 'driverPhotoUrl'],
    HotelHousekeepingTask: ['beforePhotoUrl', 'afterPhotoUrl'], CargoParcel: ['proofOfDeliveryUrl'],
    Trade: ['proofUrl'], TradeAccount: ['verificationScreenshot'], CorporatePurchaseLog: ['screenshotUrl'],
    VendorApplication: ['idImageFront', 'idImageBack', 'selfieWithId', 'proofOfAddress'],
    AccountFeedback: ['audioFileUrl'], SupportMessage: ['imageUrl'],
};
const LISTS = { HotelRoom: ['imageUrls'] };
const JSON_COLUMNS = {
    ContentReport: ['snapshot'], ContentHide: ['before'], EscrowDispute: ['evidenceUrls'],
    BusinessReview: ['photoUrls'], BusinessLocation: ['galleryUrls'], BusinessProduct: ['imageUrls', 'media'],
    TransitVehicle: ['imageUrls'], StorefrontVersion: ['snapshot'],
};

const pairs = (map) => Object.entries(map).flatMap(([table, columns]) => columns.map((column) => [table, column]));
const raw = (name) => Prisma.raw(`"${name}"`);

/** Does anything still show this file? */
async function isStillShown(prisma, address) {
    const asked = [
        ...pairs(COLUMNS).map(([t, c]) => Prisma.sql`EXISTS (SELECT 1 FROM ${raw(t)} WHERE ${raw(c)} = ${address})`),
        ...pairs(LISTS).map(([t, c]) => Prisma.sql`EXISTS (SELECT 1 FROM ${raw(t)} WHERE ${address} = ANY(${raw(c)}))`),
        ...pairs(JSON_COLUMNS).map(([t, c]) => Prisma.sql`EXISTS (SELECT 1 FROM ${raw(t)} WHERE position(${address} IN ${raw(c)}::text) > 0)`),
    ];
    const [{ shown }] = await prisma.$queryRaw`SELECT (${Prisma.join(asked, ' OR ')}) AS "shown"`;
    return shown;
}

/** Blanks what messages deleted more than a day ago still hold. Returns how many. */
async function blankDeletedMessages(prisma, { now = new Date() } = {}) {
    const before = new Date(now.getTime() - KEEP_DELETED_MS);
    const kinds = [
        ['directMessage', 'messageType', 'DIRECT_MESSAGE', ''],
        ['groupMessage', 'type', 'GROUP_MESSAGE', null],
    ];
    let count = 0;
    for (const [model, type, target, noWords] of kinds) {
        const holdsSomething = [
            noWords === '' ? { content: { not: '' } } : { content: { not: null } },
            { mediaUrl: { not: null } }, { editedContent: { not: null } }, { replyToText: { not: null } },
            { metadata: { not: Prisma.AnyNull } }, { linkPreview: { not: Prisma.AnyNull } },
            { stickerAssetPath: { not: null } },
        ];
        for (let after = null; ;) {
            const rows = await prisma[model].findMany({
                where: {
                    deletedAt: { lt: before }, [type]: { in: ORDINARY }, OR: holdsSomething,
                    ...(after ? { id: { gt: after } } : {}),
                },
                select: { id: true }, orderBy: { id: 'asc' }, take: BATCH,
            });
            if (rows.length === 0) break;
            after = rows[rows.length - 1].id;
            const hidden = new Set((await prisma.contentHide.findMany({
                where: { openKey: { in: rows.map((r) => `${target}:${r.id}`) } }, select: { targetId: true },
            })).map((h) => h.targetId));
            const ids = rows.map((r) => r.id).filter((id) => !hidden.has(id));
            const done = await prisma[model].updateMany({
                // Asked again: a hidden message may have been put back meanwhile.
                where: { id: { in: ids }, deletedAt: { lt: before } },
                data: {
                    content: noWords, editedContent: null, mediaUrl: null, mediaWaveformPeaks: Prisma.DbNull,
                    metadata: Prisma.DbNull, linkPreview: Prisma.DbNull, stickerAssetPath: null,
                    replyToText: null, replyToSenderName: null, reactions: {},
                },
            });
            count += done.count;
        }
    }
    return count;
}

/** Takes the listed files out of the picture store. Returns { removed, kept, failed }. */
async function removeLeftFiles(prisma, { now = new Date() } = {}) {
    const result = { removed: 0, kept: 0, failed: 0 };
    // Without a picture store nothing is dropped from the list.
    if (!cloudinaryService.canKeepPrivately()) return result;
    const rows = await prisma.fileLeftover.findMany({
        where: { since: { lt: new Date(now.getTime() - SETTLE_MS) }, tries: { lt: MAX_TRIES } },
        orderBy: { since: 'asc' }, take: BATCH,
    });
    for (const { address, since, tries } of rows) {
        // Only the entry that was read: a file listed again meanwhile is looked at again.
        const entry = { address, since };
        try {
            const file = inOurStore(address);
            if (!file || !LEAVES.test(file.publicId) || await isStillShown(prisma, address)) {
                await prisma.fileLeftover.deleteMany({ where: entry });
                result.kept += 1;
                continue;
            }
            await cloudinaryService.removeFromStore(file);
            await prisma.fileLeftover.deleteMany({ where: entry });
            result.removed += 1;
        } catch (err) {
            result.failed += 1;
            logger.error({ err, tries: tries + 1 }, '[storedFiles] a file that nothing shows was not removed');
            // Each time a longer wait: 1 hour, 2, 4 … up to a day.
            await prisma.fileLeftover.updateMany({
                where: entry,
                data: { tries: { increment: 1 }, since: new Date(now.getTime() + Math.min(24, 2 ** tries) * HOUR) },
            }).catch(() => {});
        }
    }
    return result;
}

/** Is this file named anywhere, however its address is written? For the sweep, which must never guess. */
async function isNamedAnywhere(prisma, publicId) {
    const asked = [
        ...pairs(COLUMNS).map(([t, c]) => Prisma.sql`EXISTS (SELECT 1 FROM ${raw(t)} WHERE position(${publicId} IN ${raw(c)}) > 0)`),
        ...pairs(LISTS).map(([t, c]) => Prisma.sql`EXISTS (SELECT 1 FROM ${raw(t)} WHERE position(${publicId} IN array_to_string(${raw(c)}, ' ')) > 0)`),
        ...pairs(JSON_COLUMNS).map(([t, c]) => Prisma.sql`EXISTS (SELECT 1 FROM ${raw(t)} WHERE position(${publicId} IN ${raw(c)}::text) > 0)`),
    ];
    const [{ named }] = await prisma.$queryRaw`SELECT (${Prisma.join(asked, ' OR ')}) AS "named"`;
    return named;
}

/**
 * Finds what the list never knew: files from before the list existed, and
 * uploads that were never sent. Only the folders of passing things, only files
 * two days old, and only when nothing names them. Such a file is put on the
 * list, so it leaves the same way as every other and is looked at once more.
 *
 * It trusts this database to know every file in the store, so it runs only on
 * the live server: a copy of the server beside another database would take
 * living files for forgotten ones.
 */
async function findForgottenFiles(prisma, { now = new Date(), live = process.env.NODE_ENV === 'production' && process.env.RENDER === 'true' } = {}) {
    if (!live || !cloudinaryService.canKeepPrivately()) return { seen: 0, listed: 0 };
    const result = { seen: 0, listed: 0 };
    for (const folder of ['stories', 'chat', 'users/avatars', 'avatars']) {
        for (const resourceType of ['image', 'video', 'raw']) {
            let after = null;
            do {
                const page = await cloudinaryService.listStored({ prefix: `azaman/${folder}/`, resourceType, after });
                for (const file of page.files) {
                    result.seen += 1;
                    const old = file.madeAt instanceof Date && now.getTime() - file.madeAt.getTime() > KEEP_UNNAMED_MS;
                    if (!old || !LEAVES.test(file.publicId) || !inOurStore(file.address)) continue;
                    if (await isNamedAnywhere(prisma, file.publicId)) continue;
                    await prisma.fileLeftover.createMany({ data: [{ address: file.address, since: now }], skipDuplicates: true });
                    result.listed += 1;
                }
                after = page.next;
            } while (after && result.seen < MOST_IN_A_SWEEP);
        }
    }
    return result;
}

/** Once a day: the forgotten files. */
async function sweep(prisma) {
    try {
        const found = await findForgottenFiles(prisma);
        logger.info(found, '[storedFiles] looked for forgotten files');
        return found;
    } catch (err) {
        logger.error({ err }, '[storedFiles] the search for forgotten files failed');
        return null;
    }
}

/** The whole clean-up, every ten minutes. */
async function cleanUp(prisma) {
    // Once an hour the store is asked how it stands, so the admin portal shows
    // whether it answers, and how full it is, before anybody uploads.
    if (cloudinaryService.storeUsage && Date.now() - askedAt > HOUR) {
        askedAt = Date.now();
        await cloudinaryService.storeUsage().catch((err) => logger.warn({ err }, '[storedFiles] the picture store did not answer'));
    }
    try {
        const blanked = await blankDeletedMessages(prisma);
        const files = await removeLeftFiles(prisma);
        if (blanked || files.removed || files.failed) logger.info({ blanked, ...files }, '[storedFiles] cleaned up');
        return { blanked, ...files };
    } catch (err) {
        logger.error({ err }, '[storedFiles] clean-up failed');
        return null;
    }
}

module.exports = { cleanUp, sweep, findForgottenFiles, blankDeletedMessages, removeLeftFiles, isStillShown, COLUMNS, LISTS, JSON_COLUMNS, ORDINARY };
