// middleware/wholeNumberParams.js
// =============================================================================
// Some addresses carry a row's number ("/api/stories/12/viewers"). Anything
// else in that place names nothing, so it is "not found", and never reaches
// the database.
//
//   wholeNumberParams(router, 'id', 'itemId')
//   wholeNumberParams(router, 'id', { status, code, message })   another answer
// =============================================================================
'use strict';

const LARGEST = 2147483647; // the database's own limit for these columns

function wholeNumberParams(router, ...names) {
    const said = typeof names.at(-1) === 'object' ? names.pop() : {};
    const { status = 404, code = 'NOT_FOUND', message = 'Not found.' } = said;
    for (const name of names) {
        router.param(name, (req, res, next, value) => {
            if (/^[1-9]\d{0,9}$/.test(value) && Number(value) <= LARGEST) return next();
            return res.status(status).json({ success: false, code, message });
        });
    }
    return router;
}

module.exports = { wholeNumberParams };
