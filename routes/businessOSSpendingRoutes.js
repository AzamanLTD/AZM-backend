// routes/businessOSSpendingRoutes.js
// =============================================================================
// Money of a month and what was spent. Mounted inside businessOSRoutes, so
// every path is under /api/business-os and passes its sign-in and rights.
//
//   GET    /finance/month?month=YYYY-MM                  in, out, left
//   GET    /finance/spending?month=&after=&limit=        what went out
//   POST   /finance/spending { amountGhs, kind, note?, date?, localId }
//   DELETE /finance/spending/:id                         taken back
//   GET | POST /finance/spending/:id/photo               the paper (field `photo`)
//
// The rules are in services/businessOS/spendingService.js. Who acts comes from
// the session and which business from getBusinessProfileId, never the body.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { isAdminLookingIn } = require('../services/testingBusiness');
const { uploadPaperPhoto } = require('../middleware/receiptImage');
const spending = require('../services/businessOS/spendingService');

module.exports = function register(router, requirePermission, getBusinessProfileId, getPrisma) {
    const route = (act) => async (req, res) => {
        try {
            const out = await act(req, {
                prisma: getPrisma(req), businessProfileId: await getBusinessProfileId(req),
                actor: { id: req.user.id, name: req.user.username }, ip: req.ip,
            });
            const { status = 200, ...body } = out;
            return res.status(status).json({ success: true, ...body });
        } catch (err) {
            if (err && err.statusCode) return res.status(err.statusCode).json({ success: false, ...(err.code ? { code: err.code } : {}), message: err.message });
            logger.error({ err: { message: err && err.message, stack: err && err.stack } }, '[spending] request failed');
            return res.status(500).json({ success: false, message: 'That did not work. Try again.' });
        }
    };
    const see = requirePermission('finance.view');
    const write = requirePermission('finance.ledger.manage');
    // A paper: never cached, never for an admin looking in.
    const privately = (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        if (isAdminLookingIn(req)) return res.status(403).json({ success: false, message: 'Use a workplace account.' });
        return next();
    };

    router.get('/finance/month', see, route(async (req, { prisma, businessProfileId }) => {
        const business = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { createdAt: true } });
        return { money: await spending.getMonth(prisma, { businessProfileId, joinedAt: business?.createdAt, month: req.query.month }) };
    }));
    router.get('/finance/spending', see, route(async (req, { prisma, businessProfileId }) => ({
        ...(await spending.listSpending(prisma, { businessProfileId, month: req.query.month, after: req.query.after, limit: req.query.limit })),
        kinds: spending.KINDS.map(({ key, name }) => ({ key, name })),
    })));
    router.post('/finance/spending', write, route(async (req, act) => {
        const { expense, repeated } = await spending.writeDown(act.prisma, { ...act, body: req.body || {} });
        return { status: repeated ? 200 : 201, expense };
    }));
    router.delete('/finance/spending/:id', write, route((req, act) => spending.takeBack(act.prisma, { ...act, id: req.params.id })));
    router.get('/finance/spending/:id/photo', privately, see, route((req, { prisma, businessProfileId }) => spending.openPhoto(prisma, { businessProfileId, id: req.params.id })));
    router.post('/finance/spending/:id/photo', privately, write, uploadPaperPhoto, route((req, { prisma, businessProfileId, actor }) => spending.savePhoto(prisma, {
        businessProfileId, id: req.params.id, file: req.file, userId: actor.id,
    })));
};
