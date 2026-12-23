// utils/pagination.js
// =============================================================================
// AZAMAN V2 — CURSOR PAGINATION HELPERS
//
// Phase I (2026-05-25): every list endpoint that previously returned an
// unbounded array (or used offset pagination on a millions-of-rows table)
// migrates to cursor pagination. Offset pagination still works for callers
// that haven't been updated — when `cursor` is absent we fall back to the
// legacy page/limit shape.
//
// Why cursor over offset:
//   - Offset pagination on `(userId, createdAt DESC)` becomes O(N + skip)
//     once tables grow. Page 50 of /notifications scans 1000 rows just to
//     return 20.
//   - Cursor pagination is O(limit) regardless of position — Postgres uses
//     the composite index directly.
//   - Cursor is also append-stable: a row inserted while the user is paging
//     never causes a duplicate or skip, which offset cannot guarantee.
//
// Caller pattern (controller side):
//
//     const { take, cursor, mode } = parsePagination(req.query);
//     const rows = await prisma.foo.findMany({
//         where: { ... },
//         orderBy: { createdAt: 'desc' },
//         take,
//         ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {})
//     });
//     res.json(buildPageEnvelope(rows, take, mode));
// =============================================================================

const DEFAULT_LIMIT = 20;
const MAX_LIMIT     = 100;

/**
 * Parse pagination query params. Returns a normalised shape that controllers
 * can pass straight to Prisma.
 *
 * Accepted query params:
 *   - cursor : opaque ID of the LAST row in the previous page. When present,
 *              we ignore `page` entirely and emit a cursor-mode envelope.
 *   - limit  : page size (capped at MAX_LIMIT, defaulted to DEFAULT_LIMIT).
 *   - page   : 1-based page index, used only in legacy mode (no cursor).
 *
 * @param {Record<string, string | string[]>} query
 * @returns {{ take: number, cursor: string|number|null, page: number, skip: number, mode: 'cursor'|'offset' }}
 */
function parsePagination(query = {}) {
    const limitRaw = parseInt(query.limit, 10);
    const take = Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, MAX_LIMIT)
        : DEFAULT_LIMIT;

    const cursorRaw = query.cursor != null ? String(query.cursor).trim() : '';
    if (cursorRaw) {
        // Numeric IDs (Trade, Ad) come through as strings on the wire; convert.
        const cursorNum = Number(cursorRaw);
        const cursor = Number.isFinite(cursorNum) && /^-?\d+$/.test(cursorRaw)
            ? cursorNum
            : cursorRaw;
        return { take, cursor, page: 1, skip: 0, mode: 'cursor' };
    }

    const pageRaw = parseInt(query.page, 10);
    const page = Number.isFinite(pageRaw) && pageRaw > 0 ? pageRaw : 1;
    return { take, cursor: null, page, skip: (page - 1) * take, mode: 'offset' };
}

/**
 * Prisma `take` for a page of `take` rows: one row more, so the page knows
 * whether another follows (splitProbe).
 */
function probeTake(take) {
    return take + 1;
}

/**
 * Split rows fetched with probeTake into the page's own rows and whether
 * more follow: the extra row, when it came back, is the proof of a next page
 * and is not part of this one.
 *
 * @returns {{ rows: Array, more: boolean }}
 */
function splitProbe(fetched, take) {
    return fetched.length > take
        ? { rows: fetched.slice(0, take), more: true }
        : { rows: fetched, more: false };
}

/**
 * Wrap a result array in the envelope shape every Phase-I list endpoint
 * returns. `nextCursor` is the id of the last row when there is more data;
 * null when the page is the final one.
 *
 * Whether more follow: `options.more` when the caller fetched one row beyond
 * the page (probeTake / splitProbe), else proven by rows still holding that
 * row, else by `total` in offset mode. Only without any of these does a full
 * page count as "maybe more". It used to be `rows.length === take` always,
 * so a page that held exactly the last `take` rows said hasMore: true (a
 * KYC queue of 1 at limit 1 offered a second, empty page).
 *
 * In offset mode we also surface `page`/`limit` so legacy clients keep
 * working without code changes.
 *
 * @param {Array} rows         the page's rows (or the fetched rows with the extra one)
 * @param {number} take        the page size we asked for
 * @param {'cursor'|'offset'} mode
 * @param {number} [page]      legacy offset-mode page number
 * @param {number|null} [total] optional total count for offset-mode UIs
 * @param {{ more?: boolean }} [options]
 * @returns {{ nextCursor: string|number|null, hasMore: boolean, limit: number, page?: number, total?: number }}
 */
function buildPageEnvelope(rows, take, mode, page, total, options = {}) {
    const pageRows = rows.length > take ? rows.slice(0, take) : rows;
    let hasMore;
    if (typeof options.more === 'boolean') hasMore = options.more;
    else if (rows.length > take) hasMore = true;
    else if (mode === 'offset' && typeof total === 'number') hasMore = ((page ?? 1) - 1) * take + pageRows.length < total;
    else hasMore = rows.length === take;
    const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
    const nextCursor = hasMore && lastRow != null ? lastRow.id : null;

    const env = { nextCursor, hasMore, limit: take };
    if (mode === 'offset') {
        env.page = page ?? 1;
        if (typeof total === 'number') env.total = total;
    }
    return env;
}

module.exports = { parsePagination, buildPageEnvelope, probeTake, splitProbe, DEFAULT_LIMIT, MAX_LIMIT };
