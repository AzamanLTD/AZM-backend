// controllers/contentReportController.js — reports of people and content
// (services/contentReportService). The staff routes are in routes/adminRoutes.js.
'use strict';

const logger = require('../src/config/logger');
const { audit } = require('../utils/audit');
const reports = require('../services/contentReportService');
const hides = require('../services/contentHideService');
const { adminRoleHolds } = require('../middleware/requireEffectivePermission');

const wrap = (fn) => async (req, res) => {
    try {
        await fn(req, res, req.app.get('prisma'));
    } catch (err) {
        if (err instanceof reports.ContentReportError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        logger.error({ err }, '[contentReports] request failed');
        return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    }
};

exports.create = wrap(async (req, res, prisma) => {
    const { report, created } = await reports.createReport(prisma, req.user.id, req.body);
    res.status(created ? 201 : 200).json({ success: true, report });
});

exports.list = wrap(async (req, res, prisma) => {
    const { status, cursor } = req.query;
    const page = await reports.listReports(prisma, { status, cursor });
    // A report can hold a private message, so reading them is recorded too.
    await audit(prisma, {
        actorId: req.user.id, actorName: req.user.username, action: 'VIEW_CONTENT_REPORTS',
        targetType: 'CONTENT_REPORT', ipAddress: req.ip,
        metadata: { status: status ?? null, reportIds: page.reports.map((r) => r.id) },
    });
    res.json({ success: true, ...page, reports: await hides.withHidden(prisma, page.reports) });
});

// One report, opened to be decided: also what was reported and done before.
exports.open = wrap(async (req, res, prisma) => {
    const [report] = await hides.withHidden(prisma, [await reports.readReport(prisma, req.params.id)]);
    const history = await hides.historyOf(prisma, report);
    await audit(prisma, {
        actorId: req.user.id, actorName: req.user.username, action: 'OPEN_CONTENT_REPORT',
        targetType: 'CONTENT_REPORT', targetId: report.id, ipAddress: req.ip,
        metadata: { reportedType: report.targetType, reportedId: report.targetId },
    });
    res.json({ success: true, report, history });
});

const doing = (req, prisma) => {
    const io = req.app.get('socketio');
    const NotificationService = require('../services/notificationService');
    return {
        prisma, io,
        notifications: req.app.get('notificationService') || new NotificationService(prisma, io),
        refreshPage: (id) => require('../services/storefrontRenderService').invalidateCache(id),
    };
};
const by = (req) => ({ actor: req.user, ipAddress: req.ip, holds: (right) => adminRoleHolds(req, right) });

exports.act = wrap(async (req, res, prisma) => {
    const { action, ban, reason } = req.body || {};
    const done = await hides.hideReported(doing(req, prisma), { reportId: req.params.id, action, ban, reason, ...by(req) });
    res.json({ success: true, ...done });
});

exports.putBack = wrap(async (req, res, prisma) => {
    const done = await hides.putBack(doing(req, prisma), { hideId: req.params.hideId, reason: req.body?.reason, ...by(req) });
    res.json({ success: true, ...done });
});

exports.review = wrap(async (req, res, prisma) => {
    const { status, note } = req.body || {};
    const report = await reports.reviewReport(prisma, {
        reportId: req.params.id, actor: req.user, ipAddress: req.ip, status, note,
    });
    res.json({ success: true, report });
});
