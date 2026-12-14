'use strict';
// =============================================================================
// Which BusinessCategory values the live database can store.
//
// FUEL was added to the BusinessCategory enum after the first release. The
// value reaches a database only when the installer in infra/lib/fuelCategoryDdl.js
// (or the matching prisma/migrations folder) has been applied. A server can be
// deployed before that happens. Until the value exists, writing it (or filtering
// by it) makes Postgres reject the statement with "invalid input value for enum",
// which would surface as a 500.
//
// So every path that would send FUEL to the database asks this module first and
// answers with a plain 4xx (or an empty/unavailable result) while the value is
// missing. The answer is read from pg_enum, never assumed:
//   - present  -> remembered for the life of the process (enum values are never removed)
//   - missing  -> re-checked after RECHECK_MS, so the feature switches on by itself
//                 shortly after the installer has run
//   - probe fails (no database, stub client) -> treated as missing, never as present
// Categories that have always existed are never probed.
// =============================================================================

const GATED_CATEGORIES = Object.freeze(['FUEL']);
const RECHECK_MS = 30 * 1000;

const state = new Map(); // category -> { present: boolean, checkedAt: number }

function isGatedCategory(category) {
    return GATED_CATEGORIES.includes(category);
}

async function probe(prisma, category) {
    try {
        const rows = await prisma.$queryRaw`
            SELECT 1 AS present
              FROM pg_enum e
              JOIN pg_type t ON t.oid = e.enumtypid
             WHERE t.typname = 'BusinessCategory' AND e.enumlabel = ${category}
             LIMIT 1`;
        return Array.isArray(rows) && rows.length > 0;
    } catch (_err) {
        return false;
    }
}

/**
 * True when the database can store `category`. Always true for categories that
 * have existed since the first release.
 */
async function isCategoryAvailable(prisma, category, now = Date.now()) {
    if (!isGatedCategory(category)) return true;
    const known = state.get(category);
    if (known && (known.present || now - known.checkedAt < RECHECK_MS)) return known.present;
    const present = await probe(prisma, category);
    state.set(category, { present, checkedAt: now });
    return present;
}

/** Which of `categories` the database cannot store yet (in input order, no repeats). */
async function unavailableCategories(prisma, categories) {
    const out = [];
    for (const c of categories) {
        if (isGatedCategory(c) && !out.includes(c) && !(await isCategoryAvailable(prisma, c))) out.push(c);
    }
    return out;
}

function unavailableMessage(category) {
    return `The ${category} category is not available yet. Try again later or choose another category.`;
}

function resetCategoryAvailabilityForTests() {
    state.clear();
}

module.exports = {
    GATED_CATEGORIES,
    RECHECK_MS,
    isGatedCategory,
    isCategoryAvailable,
    unavailableCategories,
    unavailableMessage,
    resetCategoryAvailabilityForTests,
};
