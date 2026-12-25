'use strict';

// The business's own products, as its people work on them:
//   GET  /api/business/products/manage              the list
//   GET  /api/business/products/manage/:productId   one, for the editor
//   POST /api/business/products/save                a new one
//   PUT  /api/business/products/:productId/save     a change
// Reading and changing need the rights of the older product routes.

const logger = require('../src/config/logger');
const { actorProfile } = require('../services/businessActor');
const { PRODUCT_FULL_READ, PRODUCT_PHOTO_RIGHT, PRODUCT_PHOTO_WORK, isPhotoOnlyActor } = require('../services/productMedia');
const { listForWork } = require('../services/productListService');
const { saveProduct, readForWork } = require('../services/productSaveService');
const { editorView, photoView } = require('../services/productWorkView');
const { suggestForSaved } = require('../services/marketplace/productSubcategoryService');

const answer = (rights, work) => async (req, res) => {
    try {
        const prisma = req.app.get('prisma');
        const business = await actorProfile(prisma, req, rights, { id: true, businessName: true, category: true });
        if (!business) return res.status(403).json({ success: false, code: 'NOT_ALLOWED', message: 'You are not allowed to do this for this business.' });
        return await work({ req, res, prisma, business, photoOnly: isPhotoOnlyActor(business._actor) });
    } catch (err) {
        const status = err.status || err.statusCode;
        if (!status) {
            logger.error({ err }, '[productWork] failed');
            return res.status(500).json({ success: false, message: 'Something went wrong. Nothing was changed.' });
        }
        const { code, message, field, fields, product, stockQty } = err;
        return res.status(status).json({ success: false, code, message, field, fields, product, stockQty });
    }
};

const READ = [...PRODUCT_FULL_READ, PRODUCT_PHOTO_RIGHT];

exports.list = answer(READ, async ({ req, res, prisma, business, photoOnly }) => {
    res.json({ success: true, ...await listForWork(prisma, { businessProfileId: business.id, query: req.query, photoOnly }) });
});

exports.read = answer(READ, async ({ req, res, prisma, business, photoOnly }) => {
    const product = await readForWork(prisma, { businessProfileId: business.id, productId: req.params.productId });
    if (!product) return res.status(404).json({ success: false, code: 'PRODUCT_NOT_FOUND', message: 'Product not found.' });
    return res.json({ success: true, product: (photoOnly ? photoView : editorView)(product) });
});

exports.save = answer(PRODUCT_PHOTO_WORK, async ({ req, res, prisma, business, photoOnly }) => {
    const { _actor: actor } = business;
    const { productId, already, created } = await saveProduct(prisma, {
        business, productId: req.params.productId ?? null, body: req.body, ip: req.ip, permissions: actor.permissions,
        actor: { id: req.user.id, username: req.user.username, isAdmin: Boolean(actor.isAdmin) },
    });
    const product = await readForWork(prisma, { businessProfileId: business.id, productId });
    // What it could be sorted under, for the shop to confirm. Only a suggestion.
    const subcategorySuggestion = created ? await suggestForSaved(prisma, business.id, product).catch(() => null) : null;
    res.status(created ? 201 : 200).json({
        success: true, already, product: (photoOnly ? photoView : editorView)(product), ...(created ? { subcategorySuggestion } : {}),
    });
});
