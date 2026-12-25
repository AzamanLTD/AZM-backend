// routes/paperRoutes.js — mounted at /api/papers, behind paperLimiter
// =============================================================================
// Opening identity and business papers (services/privatePapers.js).
//
//   GET /link?of=<record>      signed in: { success, url, expiresAt, kind, outside }
//   GET /open/<name>?t=<seal>  the address the lists carry; goes on to the file
// =============================================================================
'use strict';

const express = require('express');
const logger = require('../src/config/logger');
const { protect } = require('../middleware/authMiddleware');
const papers = require('../services/privatePapers');

const router = express.Router();

// Neither an answer nor the address it was asked with may stay anywhere.
const leaveNoTrace = (req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
    next();
};

router.get('/link', leaveNoTrace, protect, async (req, res) => {
    try {
        const opened = await papers.openPaper(req.app.get('prisma'), req.user, req.query.of, { ip: req.ip });
        return res.status(200).json({ success: true, ...opened });
    } catch (err) {
        if (papers.answerPaperError(res, err)) return undefined;
        logger.error({ err }, '[papers.link] failed');
        return res.status(500).json({ success: false, message: 'This paper could not be opened. Try again.' });
    }
});

// A browser shows this one as a picture, without a sign-in; the seal says who
// it was made for.
router.get('/open/:name', leaveNoTrace, async (req, res) => {
    const door = papers.readDoor(req.query.t);
    if (!door) return res.status(403).type('text/plain').send('This link has ended. Go back and open the paper again.');
    try {
        const prisma = req.app.get('prisma');
        const viewer = await prisma.user.findUnique({
            where: { id: door.by }, select: { id: true, username: true, isDeleted: true, banStatus: true },
        });
        if (!viewer || viewer.isDeleted || viewer.banStatus !== 'ACTIVE') {
            return res.status(403).type('text/plain').send('You cannot open this paper.');
        }
        // The file's own address ends with this one, give or take a minute.
        const until = new Date(Math.max(door.till, Date.now() + 60_000));
        const { url } = await papers.openPaper(prisma, viewer, door.of, { ip: req.ip, until });
        return res.redirect(302, url);
    } catch (err) {
        if (err instanceof papers.PaperError) return res.status(err.status).type('text/plain').send(err.message);
        logger.error({ err }, '[papers.open] failed');
        return res.status(500).type('text/plain').send('This paper could not be opened. Try again.');
    }
});

module.exports = router;
