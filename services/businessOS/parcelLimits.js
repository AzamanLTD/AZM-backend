'use strict';

const { holdDeskAccess } = require('./cargoAccess');

const sizes = ['SMALL', 'MEDIUM', 'LARGE'];
const fail = (statusCode, code, message) => { throw Object.assign(new Error(message), { statusCode, code }); };
function validate(value) {
    const { maxWeightKg, maxSize, allowFragile } = value || {};
    if ((maxWeightKg !== null && !(Number.isFinite(maxWeightKg) && maxWeightKg > 0 && maxWeightKg <= 5000)) ||
        (maxSize !== null && !sizes.includes(maxSize)) || typeof allowFragile !== 'boolean') {
        fail(400, 'INVALID_PARCEL_LIMITS', 'Check the maximum size, weight and fragile option.');
    }
    return { maxWeightKg, maxSize, allowFragile };
}

function read(meta) {
    return meta?.parcelLimits == null
        ? { maxSize: null, maxWeightKg: null, allowFragile: true }
        : validate(meta.parcelLimits);
}

// Use the same profile lock for settings edits, new requests and intake.
// An inspection must respect the latest committed policy, even on old requests.
async function profile(tx, id, write) {
    if (!id) fail(403, 'BUSINESS_REQUIRED', 'Select a business.');
    const rows = write
        ? await tx.$queryRaw`SELECT "category"::text, "businessMeta" FROM "BusinessProfile" WHERE id = ${id} FOR UPDATE`
        : await tx.$queryRaw`SELECT "category"::text, "businessMeta" FROM "BusinessProfile" WHERE id = ${id} FOR SHARE`;
    if (!rows.length) fail(404, 'OPERATOR_REQUIRED', 'Choose a Ride operator.');
    return rows[0];
}

async function settings(db, id, body, { actor, context } = {}) {
    const update = body !== undefined;
    const limits = update && validate(body);
    return db.$transaction(async tx => {
        const { businessMeta, category } = await profile(tx, id, update);
        if (category !== 'LOGISTICS') fail(403, 'OPERATOR_REQUIRED', 'Choose a Ride operator.');
        if (!update) return read(businessMeta);
        await holdDeskAccess(tx, { businessProfileId: id, actor, context });
        await tx.businessProfile.update({ where: { id }, data: {
            businessMeta: { ...businessMeta, parcelLimits: limits },
        } });
        return limits;
    });
}

async function enforce(tx, id, { weightKg, fragile, size }) {
    const { businessMeta } = await profile(tx, id, false);
    const limits = read(businessMeta);
    if (limits.maxWeightKg != null && weightKg > limits.maxWeightKg) {
        fail(409, 'PARCEL_WEIGHT_LIMIT', 'This operator accepts up to ' + limits.maxWeightKg + ' kg.');
    }
    if (limits.maxSize && (!sizes.includes(size) || sizes.indexOf(size) > sizes.indexOf(limits.maxSize))) {
        fail(409, 'PARCEL_SIZE_LIMIT', 'Choose a parcel size up to ' + limits.maxSize.toLowerCase() + '.');
    }
    if (fragile && !limits.allowFragile) fail(409, 'PARCEL_FRAGILE_LIMIT', 'This operator does not take fragile parcels.');
}

module.exports = { settings, read, enforce };
