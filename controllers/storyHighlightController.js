// controllers/storyHighlightController.js
// Thin controller for story highlights, close friends, and story analytics

'use strict';
const svc = require('../services/storyHighlightService');
const logger = require('../src/config/logger');

// A refusal is said in its own words; a fault of ours never is.
function refuse(res, e, where) {
  const status = e.refusalCode ? 400 : e.status;
  if (status) return res.status(status).json({ success: false, ...(e.refusalCode ? { code: e.refusalCode } : {}), message: e.message });
  logger.error({ err: e }, `[storyHighlight] ${where}`);
  return res.status(500).json({ success: false, message: 'Something went wrong. Try again.' });
}

// ── Highlights ──────────────────────────────────────────────────────────────────
exports.createHighlight = async (req, res) => {
  try {
    const hl = await svc.createHighlight(req.app.get('prisma'), {
      ...req.body,
      userId: req.user.id,
    });
    res.status(201).json({ success: true, data: hl });
  } catch (e) { refuse(res, e, 'createHighlight'); }
};

exports.listHighlights = async (req, res) => {
  try {
    // ?userId= for another person's; without it the caller's own.
    const userId = req.query.userId === undefined ? req.user.id : Number(req.query.userId);
    if (!Number.isInteger(userId) || userId <= 0) return res.status(400).json({ success: false, message: 'Unknown person.' });
    const list = await svc.listHighlights(req.app.get('prisma'), { userId, requesterId: req.user.id });
    res.json({ success: true, data: list });
  } catch (e) { refuse(res, e, 'listHighlights'); }
};

exports.getHighlight = async (req, res) => {
  try {
    const hl = await svc.getHighlight(req.app.get('prisma'), {
      highlightId: parseInt(req.params.id),
      requesterId: req.user.id,
    });
    res.json({ success: true, data: hl });
  } catch (e) { refuse(res, e, 'getHighlight'); }
};

exports.deleteHighlight = async (req, res) => {
  try {
    await svc.deleteHighlight(req.app.get('prisma'), { highlightId: parseInt(req.params.id), userId: req.user.id });
    res.json({ success: true });
  } catch (e) { refuse(res, e, 'deleteHighlight'); }
};

exports.addItem = async (req, res) => {
  try {
    const item = await svc.addItemToHighlight(req.app.get('prisma'), {
      highlightId: parseInt(req.params.id),
      userId: req.user.id,
      storyId: req.body.storyId,
    });
    res.status(201).json({ success: true, data: item });
  } catch (e) { refuse(res, e, 'addItem'); }
};

exports.removeItem = async (req, res) => {
  try {
    await svc.removeItemFromHighlight(req.app.get('prisma'), {
      highlightId: parseInt(req.params.id),
      itemId: parseInt(req.params.itemId),
      userId: req.user.id,
    });
    res.json({ success: true });
  } catch (e) { refuse(res, e, 'removeItem'); }
};

// ── Close Friends ────────────────────────────────────────────────────────────────
exports.listCloseFriends = async (req, res) => {
  try {
    const friends = await svc.listCloseFriends(req.app.get('prisma'), { userId: req.user.id });
    res.json({ success: true, data: friends });
  } catch (e) { logger.error('listCloseFriends', e); res.status(400).json({ success: false, message: e.message }); }
};

exports.addCloseFriend = async (req, res) => {
  try {
    await svc.addCloseFriend(req.app.get('prisma'), { userId: req.user.id, friendId: req.body.friendId });
    res.status(201).json({ success: true });
  } catch (e) { logger.error('addCloseFriend', e); res.status(400).json({ success: false, message: e.message }); }
};

exports.removeCloseFriend = async (req, res) => {
  try {
    await svc.removeCloseFriend(req.app.get('prisma'), { userId: req.user.id, friendId: parseInt(req.params.friendId) });
    res.json({ success: true });
  } catch (e) { logger.error('removeCloseFriend', e); res.status(400).json({ success: false, message: e.message }); }
};

// ── Story Analytics ──────────────────────────────────────────────────────────────
exports.getStoryAnalytics = async (req, res) => {
  try {
    const data = await svc.getStoryAnalytics(req.app.get('prisma'), {
      storyId: parseInt(req.params.storyId),
      userId: req.user.id,
    });
    res.json({ success: true, data });
  } catch (e) { logger.error('getStoryAnalytics', e); res.status(400).json({ success: false, message: e.message }); }
};

exports.getBusinessAnalytics = async (req, res) => {
  try {
    const data = await svc.getBusinessStoryAnalytics(req.app.get('prisma'), {
      businessProfileId: req.params.businessId,
      userId: req.user.id,
      dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo,
    });
    res.json({ success: true, data });
  } catch (e) { logger.error('getBusinessAnalytics', e); res.status(400).json({ success: false, message: e.message }); }
};
