// controllers/showcaseController.js
// =============================================================================
// The business showcase: the photo slideshow at the top of a business page,
// and its saved versions.
//
// Who may change it: the owner, or staff holding marketing.publish (the broad
// right), showcase.manage or storefront.manage (services/businessActor). The business is always the one
// the caller acts for; a businessProfileId in the body or the URL never
// chooses it. A slide or version of another business reads as not found.
//
// The list (GET /:businessProfileId) is public: it is what customers see.
// =============================================================================

const logger = require('../src/config/logger');
const ShowcaseService = require('../services/marketplace/showcaseService');
const { resolveBusinessActor } = require('../services/businessActor');

const SHOWCASE_WORK = ['marketing.publish', 'showcase.manage', 'storefront.manage'];
const MEDIA_TYPES = ['IMAGE', 'VIDEO'];
const MAX_ACTIVE_SLIDES = 30;
const MAX_URL = 2048;
const MAX_CAPTION = 500;
const MAX_LABEL = 200;

const prismaOf = (req) => req.prisma || req.app.get('prisma');
const fail = (res, status, code, message) => res.status(status).json({ success: false, code, message });

const isHttpUrl = (v) => typeof v === 'string' && v.length <= MAX_URL && /^https?:\/\/\S+$/i.test(v);

// The business whose showcase the caller manages, or null after answering.
// When the route names a business, it must be the caller's own.
async function _business(req, res, namedBusinessId = null) {
    const actor = await resolveBusinessActor(prismaOf(req), req.user, { anyOf: SHOWCASE_WORK });
    if (!actor) {
        fail(res, 403, 'NOT_PERMITTED', 'You do not have permission to change this showcase.');
        return null;
    }
    if (namedBusinessId && namedBusinessId !== actor.businessProfileId) {
        fail(res, 404, 'NOT_FOUND', 'Showcase not found.');
        return null;
    }
    return actor;
}

function _caption(value) {
    if (value === undefined) return { ok: true, value: undefined };
    if (value === null || value === '') return { ok: true, value: null };
    if (typeof value !== 'string' || value.length > MAX_CAPTION) return { ok: false };
    return { ok: true, value: value.trim() };
}

exports.add = async (req, res) => {
    try {
        const actor = await _business(req, res, req.body?.businessProfileId || null);
        if (!actor) return;
        const prisma = prismaOf(req);
        const { mediaUrl, mediaType, thumbnailUrl } = req.body || {};
        if (!isHttpUrl(mediaUrl)) return fail(res, 400, 'INVALID_MEDIA_URL', 'A photo or video link is required.');
        if (thumbnailUrl != null && thumbnailUrl !== '' && !isHttpUrl(thumbnailUrl)) {
            return fail(res, 400, 'INVALID_THUMBNAIL_URL', 'The thumbnail link is not valid.');
        }
        const type = String(mediaType || 'IMAGE').toUpperCase();
        if (!MEDIA_TYPES.includes(type)) return fail(res, 400, 'INVALID_MEDIA_TYPE', 'Media must be a photo or a video.');
        const caption = _caption(req.body?.caption);
        if (!caption.ok) return fail(res, 400, 'INVALID_CAPTION', `A caption is at most ${MAX_CAPTION} characters.`);

        const where = { businessProfileId: actor.businessProfileId, isActive: true };
        const active = await prisma.businessShowcase.count({ where });
        if (active >= MAX_ACTIVE_SLIDES) {
            return fail(res, 409, 'SHOWCASE_FULL', `A showcase holds up to ${MAX_ACTIVE_SLIDES} slides. Remove one first.`);
        }
        const last = await prisma.businessShowcase.findFirst({
            where, orderBy: { displayOrder: 'desc' }, select: { displayOrder: true },
        });
        const item = await prisma.businessShowcase.create({
            data: {
                businessProfileId: actor.businessProfileId,
                mediaUrl,
                mediaType: type,
                thumbnailUrl: thumbnailUrl || null,
                caption: caption.value ?? null,
                displayOrder: last ? last.displayOrder + 1 : 0,
                isActive: true,
            },
        });
        res.status(201).json({ success: true, item });
    } catch (err) {
        logger.error({ err }, '[showcase] add failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The slide could not be added.');
    }
};

exports.list = async (req, res) => {
    try {
        const items = await new ShowcaseService(prismaOf(req)).getShowcase(req.params.businessProfileId);
        res.json({ success: true, items });
    } catch (err) {
        logger.error({ err }, '[showcase] list failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The showcase could not be loaded.');
    }
};

exports.update = async (req, res) => {
    try {
        const actor = await _business(req, res);
        if (!actor) return;
        const prisma = prismaOf(req);
        const slide = await prisma.businessShowcase.findFirst({
            where: { id: req.params.id, businessProfileId: actor.businessProfileId },
            select: { id: true },
        });
        if (!slide) return fail(res, 404, 'NOT_FOUND', 'Slide not found.');

        const data = {};
        const caption = _caption(req.body?.caption);
        if (!caption.ok) return fail(res, 400, 'INVALID_CAPTION', `A caption is at most ${MAX_CAPTION} characters.`);
        if (caption.value !== undefined) data.caption = caption.value;
        if (req.body?.displayOrder !== undefined) {
            const order = Number(req.body.displayOrder);
            if (!Number.isInteger(order) || order < 0 || order > 10000) {
                return fail(res, 400, 'INVALID_ORDER', 'The position is not valid.');
            }
            data.displayOrder = order;
        }
        if (req.body?.isActive !== undefined) data.isActive = req.body.isActive === true;
        if (!Object.keys(data).length) return fail(res, 400, 'NOTHING_TO_CHANGE', 'Nothing to change.');

        const item = await prisma.businessShowcase.update({ where: { id: slide.id }, data });
        res.json({ success: true, item });
    } catch (err) {
        logger.error({ err }, '[showcase] update failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The slide could not be changed.');
    }
};

// Removing hides the slide (isActive false); a saved version can bring it back.
exports.delete = async (req, res) => {
    try {
        const actor = await _business(req, res);
        if (!actor) return;
        const out = await prismaOf(req).businessShowcase.updateMany({
            where: { id: req.params.id, businessProfileId: actor.businessProfileId, isActive: true },
            data: { isActive: false },
        });
        if (!out.count) return fail(res, 404, 'NOT_FOUND', 'Slide not found.');
        res.json({ success: true });
    } catch (err) {
        logger.error({ err }, '[showcase] delete failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The slide could not be removed.');
    }
};

// Body: { orderedIds: [id, ...] } or { slides: [{ id, sortOrder | displayOrder }] }.
exports.reorder = async (req, res) => {
    try {
        const actor = await _business(req, res);
        if (!actor) return;
        const body = req.body || {};
        let order;
        if (Array.isArray(body.orderedIds)) {
            order = body.orderedIds.map((id, i) => ({ id, displayOrder: i }));
        } else if (Array.isArray(body.slides)) {
            order = body.slides.map((s, i) => ({
                id: s && s.id,
                displayOrder: Number.isInteger(s && (s.sortOrder ?? s.displayOrder)) ? (s.sortOrder ?? s.displayOrder) : i,
            }));
        } else {
            return fail(res, 400, 'INVALID_ORDER', 'Send the slides in their new order.');
        }
        const ids = order.map((o) => o.id);
        if (!ids.length || ids.length > 100 || ids.some((id) => typeof id !== 'string' || !id)
            || new Set(ids).size !== ids.length
            || order.some((o) => o.displayOrder < 0 || o.displayOrder > 10000)) {
            return fail(res, 400, 'INVALID_ORDER', 'The new order is not valid.');
        }
        const prisma = prismaOf(req);
        const owned = await prisma.businessShowcase.count({
            where: { id: { in: ids }, businessProfileId: actor.businessProfileId },
        });
        if (owned !== ids.length) return fail(res, 404, 'NOT_FOUND', 'Slide not found.');
        await prisma.$transaction(order.map((o) => prisma.businessShowcase.updateMany({
            where: { id: o.id, businessProfileId: actor.businessProfileId },
            data: { displayOrder: o.displayOrder },
        })));
        res.json({ success: true });
    } catch (err) {
        logger.error({ err }, '[showcase] reorder failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The new order could not be saved.');
    }
};

// ── Saved versions ───────────────────────────────────────────────────────────

const _snapshotOf = (slides) => slides.map((s) => ({
    mediaUrl: s.mediaUrl,
    mediaType: s.mediaType,
    thumbnailUrl: s.thumbnailUrl,
    caption: s.caption,
    displayOrder: s.displayOrder,
    isActive: s.isActive,
}));

exports.publishVersion = async (req, res) => {
    try {
        const actor = await _business(req, res, req.params.businessProfileId);
        if (!actor) return;
        const prisma = prismaOf(req);
        const label = req.body?.label;
        if (label != null && (typeof label !== 'string' || label.length > MAX_LABEL)) {
            return fail(res, 400, 'INVALID_LABEL', `A label is at most ${MAX_LABEL} characters.`);
        }
        const slides = await prisma.businessShowcase.findMany({
            where: { businessProfileId: actor.businessProfileId, isActive: true },
            orderBy: { displayOrder: 'asc' },
        });
        if (slides.length === 0) return fail(res, 400, 'SHOWCASE_EMPTY', 'Add a slide before saving a version.');
        const version = await prisma.storefrontVersion.create({
            data: {
                businessProfileId: actor.businessProfileId,
                snapshot: _snapshotOf(slides),
                label: label ? label.trim() : null,
                publishedBy: String(req.user.id),
            },
        });
        res.status(201).json({ success: true, version });
    } catch (err) {
        logger.error({ err }, '[showcase] publish failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The version could not be saved.');
    }
};

exports.listVersions = async (req, res) => {
    try {
        const actor = await _business(req, res, req.params.businessProfileId);
        if (!actor) return;
        const versions = await prismaOf(req).storefrontVersion.findMany({
            where: { businessProfileId: actor.businessProfileId },
            orderBy: { createdAt: 'desc' },
            take: 50,
        });
        res.json({
            success: true,
            versions: versions.map((v) => ({
                id: v.id,
                label: v.label,
                publishedBy: v.publishedBy,
                createdAt: v.createdAt,
                slideCount: Array.isArray(v.snapshot) ? v.snapshot.length : 0,
            })),
        });
    } catch (err) {
        logger.error({ err }, '[showcase] versions failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The saved versions could not be loaded.');
    }
};

// Replaces every slide with the saved version, in one transaction, and saves
// the result as a new version so the revert itself can be undone.
exports.revertToVersion = async (req, res) => {
    try {
        const actor = await _business(req, res, req.params.businessProfileId);
        if (!actor) return;
        const businessProfileId = actor.businessProfileId;
        const done = await prismaOf(req).$transaction(async (tx) => {
            const version = await tx.storefrontVersion.findFirst({
                where: { id: req.params.versionId, businessProfileId },
            });
            if (!version) return null;
            const snapshot = (Array.isArray(version.snapshot) ? version.snapshot : [])
                .filter((s) => s && isHttpUrl(s.mediaUrl));
            await tx.businessShowcase.deleteMany({ where: { businessProfileId } });
            if (snapshot.length) {
                await tx.businessShowcase.createMany({
                    data: snapshot.map((s, i) => ({
                        businessProfileId,
                        mediaUrl: s.mediaUrl,
                        mediaType: MEDIA_TYPES.includes(s.mediaType) ? s.mediaType : 'IMAGE',
                        thumbnailUrl: s.thumbnailUrl || null,
                        caption: typeof s.caption === 'string' ? s.caption.slice(0, MAX_CAPTION) : null,
                        displayOrder: Number.isInteger(s.displayOrder) ? s.displayOrder : i,
                        isActive: s.isActive !== false,
                    })),
                });
            }
            await tx.storefrontVersion.create({
                data: {
                    businessProfileId,
                    snapshot,
                    label: `Reverted to ${new Date(version.createdAt).toISOString().slice(0, 16).replace('T', ' ')}`,
                    publishedBy: String(req.user.id),
                },
            });
            return true;
        });
        if (!done) return fail(res, 404, 'NOT_FOUND', 'Version not found.');
        res.json({ success: true, message: 'Showcase restored.' });
    } catch (err) {
        logger.error({ err }, '[showcase] revert failed');
        fail(res, 500, 'SHOWCASE_ERROR', 'The version could not be restored.');
    }
};

module.exports._SHOWCASE_WORK = SHOWCASE_WORK;
