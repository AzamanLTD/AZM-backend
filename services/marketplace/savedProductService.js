// services/marketplace/savedProductService.js
// =============================================================================
// Products a person saved to look at again. Private to them, like a saved
// business: nobody is told, and every read and write is for the signed-in
// person only. Saving twice, or removing what is not there, is not an error.
//
// The list tells each product as it is now (storyItems.js). One that is no
// longer offered stays in the list as gone, so it can be removed knowingly
// instead of disappearing.
// =============================================================================
'use strict';

const logger = require('../../src/config/logger');
const { shelfVisibleWhere } = require('../productStockDisplay');

const PAGE = 50;
const ID = /^[A-Za-z0-9_-]{1,128}$/;

class SavedProductError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = 'SavedProductError';
        this.status = status;
        this.code = code;
    }
}

const idOf = (raw) => {
    if (typeof raw !== 'string' || !ID.test(raw)) throw new SavedProductError(400, 'INVALID_PRODUCT', 'Choose a product to save.');
    return raw;
};

async function save(prisma, userId, rawId) {
    const productId = idOf(rawId);
    const product = await prisma.businessProduct.findFirst({
        where: { id: productId, isActive: true, AND: [shelfVisibleWhere()] },
        select: { id: true, businessProfile: { select: { isSuspended: true } } },
    });
    if (!product || product.businessProfile?.isSuspended) {
        throw new SavedProductError(404, 'PRODUCT_NOT_FOUND', 'This product is no longer on offer.');
    }
    try {
        await prisma.savedProduct.create({ data: { userId, productId } });
    } catch (err) {
        // P2002: saved already, by an earlier request or one at the same moment.
        if (!err || err.code !== 'P2002') throw err;
    }
}

const remove = (prisma, userId, rawId) => prisma.savedProduct.deleteMany({ where: { userId, productId: idOf(rawId) } });

/** Which of these the person saved, as a Set; null when it could not be read. */
async function savedAmong(prisma, userId, productIds) {
    if (productIds.length === 0) return new Set();
    try {
        const rows = await prisma.savedProduct.findMany({ where: { userId, productId: { in: productIds } }, select: { productId: true } });
        return new Set(rows.map((r) => r.productId));
    } catch (err) {
        logger.warn({ err }, '[savedProduct] lookup failed; saving is not offered');
        return null;
    }
}

/** Newest first. `before` is the savedAt of the last one already shown. */
async function list(prisma, userId, { before } = {}) {
    // Required here: storyActionService, which reads items too, needs savedAmong.
    const { SHOP_SELECT, shopView, keyOf, readItems, businessNow, shown } = require('./storyItems');
    const { PROFILE_SELECT } = require('./merchantExperience');
    const from = before === undefined ? null : new Date(String(before));
    if (from && Number.isNaN(from.getTime())) throw new SavedProductError(400, 'INVALID_PAGE', 'That page could not be found.');
    const rows = await prisma.savedProduct.findMany({
        where: { userId, ...(from ? { createdAt: { lt: from } } : {}) },
        orderBy: { createdAt: 'desc' },
        take: PAGE + 1,
        select: { productId: true, createdAt: true, product: { select: { name: true } } },
    });
    const page = rows.slice(0, PAGE);
    const now = new Date();
    const found = await readItems(prisma, page.map((r) => ({ kind: 'PRODUCT', id: r.productId })), now);
    const businesses = await prisma.businessProfile.findMany({
        where: { id: { in: [...new Set([...found.values()].map((e) => e.businessProfileId))] }, isSuspended: false },
        select: { ...PROFILE_SELECT, ...SHOP_SELECT },
    });
    const shops = new Map(await Promise.all(businesses.map(async (b) => [b.id, { view: shopView(b), open: await businessNow(prisma, b, now) }])));
    return {
        products: page.map((row) => {
            const entry = found.get(keyOf({ kind: 'PRODUCT', id: row.productId }));
            const shop = entry && shops.get(entry.businessProfileId);
            return {
                savedAt: row.createdAt,
                shop: shop ? shop.view : null,
                item: shop ? shown(entry, shop.open) : { kind: 'PRODUCT', id: row.productId, name: row.product?.name || null, state: 'GONE' },
            };
        }),
        next: rows.length > PAGE ? page[PAGE - 1].createdAt : null,
    };
}

// -- HTTP --------------------------------------------------------------------

const handler = (what, run) => async (req, res) => {
    try {
        return res.json({ success: true, ...await run(req.prisma || req.app.get('prisma'), req.user.id, req) });
    } catch (err) {
        if (err instanceof SavedProductError) return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        logger.error({ err }, `[savedProduct] ${what} failed`);
        return res.status(500).json({ success: false, message: 'That did not work. Try again.' });
    }
};

module.exports = {
    save, remove, savedAmong, list,
    http: {
        save: handler('save', async (prisma, userId, req) => { await save(prisma, userId, req.body?.productId); return { saved: true }; }),
        remove: handler('remove', async (prisma, userId, req) => { await remove(prisma, userId, req.params.productId); return { saved: false }; }),
        list: handler('list', (prisma, userId, req) => list(prisma, userId, { before: req.query.before })),
    },
};
