'use strict';

// A cursor only narrows the already scoped query and never grants access.
function boundary(cursor, direction) {
    if (cursor === undefined) return {};
    const match = typeof cursor === 'string' && cursor.length === 61 &&
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)~([a-f0-9-]{36})$/.exec(cursor);
    const createdAt = match && new Date(match[1]);
    if (!match || !Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== match[1]) {
        throw Object.assign(new Error('Refresh the parcel list and try again.'), {
            statusCode: 400, code: 'INVALID_PARCEL_CURSOR',
        });
    }
    const after = direction === 'asc' ? 'gt' : 'lt';
    return { OR: [{ createdAt: { [after]: createdAt } }, { createdAt, id: { [after]: match[2] } }] };
}
module.exports = boundary;
