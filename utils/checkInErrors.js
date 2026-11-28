// utils/checkInErrors.js
// =============================================================================
// One answer for every check-in route (QR scan, AZM-ID search, direct).
//
// The routes answered 400 "bad request" for everything, so a database outage
// or a bug read to front-desk staff as "the guest's code is wrong", and they
// turned real guests away. Now:
//   503 — the QR signing key is unavailable (nothing can be checked in)
//   409 — a refusal that is about the booking's state (code already used,
//         check-in not open yet, paid stay that needs the QR)
//   500 — our fault (database, programming error): logged, generic message
//   400 — everything else: the request or booking is not valid, with the
//         service's own message
// =============================================================================

const CONFLICT_CODES = new Set(['QR_TOKEN_ALREADY_USED', 'QR_CHECKIN_NOT_OPEN', 'QR_CHECKIN_REQUIRED']);

function isServerFault(err) {
    if (!err || typeof err !== 'object') return true;
    if (err instanceof TypeError || err instanceof ReferenceError || err instanceof RangeError || err instanceof SyntaxError) return true;
    if (/^PrismaClient/.test(err.name || '')) return true;
    if (/^P\d{4}$/.test(String(err.code || ''))) return true;
    const status = Number(err.httpStatus || err.status || err.statusCode);
    return Number.isInteger(status) && status >= 500;
}

/** { status, body } for a failed check-in call. Logs our own faults. */
function checkInErrorResponse(err, logger, where) {
    const code = err && err.code ? String(err.code) : undefined;
    if (code && code.startsWith('QR_SIGNING_KEY')) {
        if (logger) logger.error({ code }, `[${where}] signing key unavailable`);
        return { status: 503, body: { success: false, code, message: 'QR check-in is temporarily unavailable.' } };
    }
    if (isServerFault(err)) {
        if (logger) logger.error({ err }, `[${where}] check-in failed`);
        return {
            status: 500,
            body: { success: false, code: 'CHECKIN_FAILED', message: 'Check-in could not be completed because of a problem on our side. Refresh the booking before trying again.' },
        };
    }
    const status = CONFLICT_CODES.has(code) ? 409 : 400;
    return { status, body: { success: false, ...(code ? { code } : {}), message: err.message } };
}

module.exports = { checkInErrorResponse, isServerFault };
