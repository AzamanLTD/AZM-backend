'use strict';

// =============================================================================
// Who a shop buys from. A supplier's own details are all a request can write;
// a supplier somebody ordered from stays, because the orders name them, and is
// hidden instead (`isActive: false`).
// =============================================================================

const LONGEST = Object.freeze({ name: 200, contactName: 200, email: 200, phone: 50, address: 500, notes: 1000 });

const refuse = (statusCode, code, message, field) => { throw Object.assign(new Error(message), { statusCode, code, ...(field ? { field } : {}) }); };

/** The details a request names, as they are kept: an empty one is null. */
function details(body) {
    const sent = body && typeof body === 'object' ? body : {};
    return Object.fromEntries(Object.keys(LONGEST).filter((field) => sent[field] !== undefined).map((field) => {
        const value = sent[field];
        if (value !== null && typeof value !== 'string') refuse(400, 'INVALID_SUPPLIER', 'A supplier\'s details must be written as words.', field);
        const text = (value ?? '').trim();
        if (text.length > LONGEST[field]) refuse(400, 'INVALID_SUPPLIER', `That is too long. Use ${LONGEST[field]} letters or fewer.`, field);
        return [field, text || null];
    }));
}

async function remove(prisma, { businessProfileId, id }) {
    const orders = await prisma.purchaseOrder.count({ where: { supplierId: id, businessProfileId } });
    if (orders > 0) refuse(409, 'SUPPLIER_HAS_ORDERS', 'You ordered from this supplier before, so they stay with those orders. Hide them instead.');
    let gone;
    try {
        gone = await prisma.supplier.deleteMany({ where: { id, businessProfileId } });
    } catch (error) {
        if (error.code !== 'P2003') throw error;
        refuse(409, 'SUPPLIER_IN_USE', 'Keep this supplier with their records. Hide them instead.');
    }
    if (gone.count !== 1) refuse(404, 'SUPPLIER_NOT_FOUND', 'This supplier is not here any more.');
}

module.exports = { details, remove };
