// GET /api/business/order-report?date=YYYY-MM-DD
// One day's orders beside the same day of the month before
// (services/businessOrderReportService.js). Answered to whoever may read the
// order figures at GET /orders/stats: the owner, staff with orders.view or
// orders.manage, and an admin scoped to the business.
const logger = require('../src/config/logger');
const { actorProfile } = require('../services/businessActor');
const { getOrderReport } = require('../services/businessOrderReportService');

const ORDER_READ = ['orders.view', 'orders.manage'];

exports.getOrderReport = async (req, res) => {
    const prisma = req.app.get('prisma');
    try {
        const profile = await actorProfile(prisma, req, ORDER_READ, { id: true, createdAt: true });
        if (!profile) {
            return res.status(403).json({ success: false, message: 'You do not have permission for this business\'s orders.' });
        }
        const report = await getOrderReport(prisma, {
            businessProfileId: profile.id,
            joinedAt: profile.createdAt,
            date: req.query.date,
        });
        res.set('Cache-Control', 'private, no-store');
        return res.status(200).json({ success: true, report });
    } catch (err) {
        if (err.statusCode === 422) {
            return res.status(422).json({ success: false, code: err.code, message: err.message });
        }
        if (err.statusCode === 503) {
            return res.status(503).json({ success: false, message: err.message });
        }
        logger.error({ err }, '[businessOrderReport] could not read the report');
        return res.status(500).json({ success: false, message: 'The report could not be loaded. Try again.' });
    }
};
