'use strict';

// =============================================================================
// Both audit logs read as one: what administrators and the system did
// (AuditLog), and which settings were changed (AdminSettingsAuditLog). Newest
// first, found by plain words, days, who did it and whom it was about.
//
// Read only. Rows are never changed or removed here.
// =============================================================================

const { Prisma } = require('@prisma/client');

const PAGE = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const bad = (message) => Object.assign(new Error(message), { status: 400, code: 'INVALID_SEARCH' });

/** Ghana's days are UTC days, and the times are stored in UTC without a zone. */
function dayOf(value, name) {
    if (value === undefined || value === '') return null;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? new Date(`${value}T00:00:00.000Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== value) throw bad(`${name} must be a day such as 2026-12-24.`);
    return day;
}
const at = (date) => Prisma.sql`${date.toISOString().replace('T', ' ').replace('Z', '')}::timestamp`;

function personOf(value, name) {
    if (value === undefined || value === '') return null;
    if (!/^\d{1,9}$/.test(String(value))) throw bad(`${name} must be a person's number.`);
    return Number(value);
}

/** Every word must be somewhere in the row. "approve business" finds APPROVE_BUSINESS. */
const wordsOf = (q) => (typeof q === 'string' ? q.trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 6) : [])
    .map((word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`);

/**
 * @param {object} asked
 *   q      words; from, to  days, both included
 *   by     the account that did it; about  the account it was done to
 *   page   from 0
 * @returns {Promise<{rows: Array, more: boolean}>} each row: id, log, action,
 *   actorId, actorName, targetType, targetId, details, createdAt
 */
async function done(prisma, { q, from, to, by, about, page = 0, size = PAGE } = {}) {
    const first = dayOf(from, 'from');
    const last = dayOf(to, 'to');
    if (first && last && last < first) throw bad('The first day must not be after the last.');
    const actor = personOf(by, 'by');
    const person = personOf(about, 'about');
    const skip = /^\d{1,4}$/.test(String(page)) ? Number(page) * size : 0;
    const wanted = [
        Prisma.sql`TRUE`,
        ...(first ? [Prisma.sql`"createdAt">=${at(first)}`] : []),
        ...(last ? [Prisma.sql`"createdAt"<${at(new Date(last.getTime() + DAY_MS))}`] : []),
        ...(actor ? [Prisma.sql`"actorId"=${actor}::int`] : []),
        ...(person ? [Prisma.sql`"targetType" IN ('USER','USER_RISK_TIER') AND "targetId"=${String(person)}`] : []),
        ...wordsOf(q).map((word) => Prisma.sql`concat_ws(' ',replace(action,'_',' '),action,"actorName",replace("targetType",'_',' '),"targetId",details::text) ILIKE ${word}`),
    ];
    const rows = await prisma.$queryRaw`SELECT * FROM (
            SELECT id,'ACTS' AS log,action,"actorId","actorName","targetType","targetId",metadata AS details,"createdAt" FROM "AuditLog"
            UNION ALL
            SELECT id,'SETTINGS',action,"adminId","adminName","targetType","targetId",changes,"createdAt" FROM "AdminSettingsAuditLog"
        ) r WHERE ${Prisma.join(wanted, ' AND ')} ORDER BY "createdAt" DESC,id LIMIT ${size + 1}::int OFFSET ${skip}::int`;
    return { rows: rows.slice(0, size), more: rows.length > size };
}

module.exports = { done };
