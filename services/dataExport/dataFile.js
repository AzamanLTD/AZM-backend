// services/dataExport/dataFile.js
// =============================================================================
// Writes a person's data file: every list in dataPlan.js, whole, a page at a
// time, straight to the reader. Nothing is held in memory beyond one page, and
// no list has a limit.
//
// A file that could not be finished must never look finished. The last thing
// written is `"complete": true`; when a read fails before that, the caller
// breaks the connection and the reader has a file that is not even valid JSON.
// =============================================================================
'use strict';

const { SECTIONS, ACCOUNT, NOT_INCLUDED } = require('./dataPlan');

const PAGE = 200;

const delegate = (prisma, model) => prisma[model[0].toLowerCase() + model.slice(1)];

/** The rows of one list, a page at a time. By `id`, and not by skipping: a row deleted meanwhile would hide another. */
async function* pages(prisma, section, userId, now) {
    const { model, where, select, id, noId } = section;
    const mine = where(userId, now);
    if (noId) {
        yield await delegate(prisma, model).findMany({ where: mine, select });
        return;
    }
    let after;
    for (;;) {
        const rows = await delegate(prisma, model).findMany({
            where: after === undefined ? mine : { AND: [mine, { [id]: { gt: after } }] },
            select: { ...select, [id]: true },
            orderBy: { [id]: 'asc' },
            take: PAGE,
        });
        if (rows.length) yield rows;
        if (rows.length < PAGE) return;
        after = rows[rows.length - 1][id];
    }
}

// The person or business a row points at, by name instead of a nested object.
function named(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
    const keys = Object.keys(value);
    if (keys.length === 1 && ['username', 'businessName', 'name'].includes(keys[0])) return value[keys[0]];
    return value;
}

function present(section, row, userId) {
    const shaped = section.shape ? section.shape(row, userId) : { ...row };
    if (!shaped) return null;
    if (!section.noId) delete shaped[section.id];
    for (const key of Object.keys(shaped)) shaped[key] = named(shaped[key]);
    return shaped;
}

// Autoincrementing bigints have no JSON form.
const json = (value) => JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? String(v) : v));

/** The account row the file opens with, or null when there is no such person. */
function readAccount(prisma, userId) {
    return prisma.user.findUnique({ where: { id: userId }, select: { ...ACCOUNT } });
}

/**
 * @param {object} account  what readAccount returned
 * @param {(text: string) => Promise<void>} write  resolves when more may be
 *   written, and rejects when the reader has gone
 */
async function writeDataFile(prisma, userId, account, now, write) {
    await write('{\n'
        + `"file": "Azaman account data",\n"exportedAt": ${json(now)},\n`
        + `"notIncluded": ${json(NOT_INCLUDED)},\n"account": ${json(account)}`);
    for (const section of SECTIONS) {
        if (section.whenPresent && !delegate(prisma, section.model)) continue;
        await write(`,\n${json(section.key)}: [`);
        let first = true;
        for await (const rows of pages(prisma, section, userId, now)) {
            const texts = rows.map((row) => present(section, row, userId)).filter(Boolean).map(json);
            if (!texts.length) continue;
            await write(`${first ? '' : ','}\n${texts.join(',\n')}`);
            first = false;
        }
        await write(first ? ']' : '\n]');
    }
    await write(',\n"complete": true\n}\n');
}

module.exports = { readAccount, writeDataFile, PAGE };
