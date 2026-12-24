'use strict';
// =============================================================================
// Two small helpers for read-only admin figures.
//
// cached(): one answer is shared by everyone who asks within `ttl`, and callers
// who arrive while it is being worked out wait for the same one.
// limited(): a database read that Postgres itself stops after a short time, so
// a figure on an admin page can never hold a connection from a customer.
// =============================================================================

function cached(ttl, work, now = Date.now) {
    let at = null, value, pending = null;
    return (...args) => {
        if (at !== null && now() - at < ttl) return Promise.resolve(value);
        if (!pending) {
            pending = Promise.resolve().then(() => work(...args))
                .then((result) => { value = result; at = now(); return result; })
                .finally(() => { pending = null; });
        }
        return pending;
    };
}

/** Run Prisma reads in one short transaction and give back their results. */
async function limited(prisma, reads, millis = 1500) {
    const results = await prisma.$transaction([
        prisma.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.trunc(millis)}`),
        ...reads,
    ]);
    return results.slice(1);
}

module.exports = { cached, limited };
