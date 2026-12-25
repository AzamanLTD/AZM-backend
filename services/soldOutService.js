// services/soldOutService.js
// =============================================================================
// Taking a dish (or a shop's product) off sale for a while, and putting it back.
//
//   { is86ed: true }                 until somebody puts it back
//   { is86ed: true, until: 'TODAY' } comes back by itself when the day is over
//                                    in Accra (Ghana keeps GMT all year)
//   { is86ed: false }                back now
//
// BusinessProduct.isAvailable stays the one thing every menu and order check
// reads. soldOutUntil only says when to turn it on again; it is empty on
// anything on sale. putBackDue runs every few minutes (src/workers/index.js) and
// before staff read what is out, and a second run changes nothing.
// =============================================================================
'use strict';

const live = require('../src/sockets/liveChannels');

const fail = (status, code, message) => Object.assign(new Error(message), { statusCode: status, code });

/** The end of today in Accra. */
const endOfDay = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

const tell = (prisma, businessProfileId, productId, isAvailable) => live.emitKitchenEverywhere(
    prisma, businessProfileId, live.EVENTS.MENU_ITEM_AVAILABILITY, { businessProfileId, productId, isAvailable },
);

/** Switch one of the business's own products off sale or on. Answers the product. */
async function setSoldOut(prisma, { businessProfileId, productId, is86ed, until = null, now = new Date() }) {
    if (typeof productId !== 'string' || !productId.trim() || typeof is86ed !== 'boolean') {
        throw fail(400, 'INVALID_INPUT', 'Choose a dish and specify whether it is sold out.');
    }
    if (until != null && until !== 'TODAY') throw fail(400, 'INVALID_INPUT', 'Sold out is for today, or until you put it back.');
    const product = await prisma.businessProduct.findUnique({ where: { id: productId } });
    if (!product || product.businessProfileId !== businessProfileId) throw fail(404, 'NOT_FOUND', 'Product not found.');
    const updated = await prisma.businessProduct.update({
        where: { id: productId },
        data: { isAvailable: !is86ed, soldOutUntil: is86ed && until === 'TODAY' ? endOfDay(now) : null },
    });
    await tell(prisma, businessProfileId, productId, updated.isAvailable);
    return updated;
}

/** Everything that was out for a day that is over goes back on sale. Answers how many. */
async function putBackDue(prisma, { businessProfileId = null, now = new Date() } = {}) {
    const due = await prisma.businessProduct.findMany({
        where: { soldOutUntil: { lte: now }, isAvailable: false, ...(businessProfileId ? { businessProfileId } : {}) },
        select: { id: true, businessProfileId: true, soldOutUntil: true },
        take: 500,
    });
    let back = 0;
    for (const row of due) {
        // Only if nobody touched it since: staff who mark it out again win.
        const { count } = await prisma.businessProduct.updateMany({
            where: { id: row.id, isAvailable: false, soldOutUntil: row.soldOutUntil },
            data: { isAvailable: true, soldOutUntil: null },
        });
        if (!count) continue;
        back += 1;
        await tell(prisma, row.businessProfileId, row.id, true);
    }
    return back;
}

module.exports = { setSoldOut, putBackDue, endOfDay };
