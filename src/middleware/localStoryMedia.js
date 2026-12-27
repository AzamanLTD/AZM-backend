const path = require('node:path');

// Local storage only. Restrict the legacy image directory before the static handler.
// A highlight deliberately keeps a snapshot even after its story expires.
module.exports = async function localStoryMedia(req, res, next) {
    let file;
    try {
        file = path.posix.normalize(decodeURIComponent(req.path).replace(/\\/g, '/'));
    } catch {
        return res.sendStatus(400);
    }
    res.set('X-Content-Type-Options', 'nosniff');
    if (/^\/proofs(?:\/|$)/i.test(file)) {
        // Older avatars also used this directory. Keep flat image links working.
        res.set('Cache-Control', 'private, no-store');
        res.set('Content-Security-Policy', "default-src 'none'; sandbox");
        if (!/^\/proofs\/[a-z0-9_-]+\.(?:jpe?g|png|webp|gif|heic|heif)$/i.test(file)) return res.sendStatus(404);
        return next();
    }
    if (!/^\/stories(?:\/|$)/i.test(file)) return next();
    res.set('Cache-Control', 'private, no-store');
    if (!/^\/stories\/\d+-\d+\.[a-zA-Z0-9]+$/.test(file)) return res.sendStatus(404);
    const base = process.env.SERVER_BASE_URL || process.env.RENDER_EXTERNAL_URL ||
        `http://localhost:${process.env.PORT || 3000}`;
    const mediaUrl = base + '/uploads' + file;
    const db = req.app.get('prisma');
    try {
        const live = await db.story.findFirst({
            where: { mediaUrl, expiresAt: { gt: new Date() }, hiddenAt: null }, select: { id: true },
        });
        if (!live && !await db.storyHighlightItem.findFirst({ where: { mediaUrl }, select: { id: true } })) {
            return res.sendStatus(404);
        }
    } catch {
        return res.sendStatus(503);
    }
    return next();
};
