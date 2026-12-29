const transactionRecords = require('../services/chat/transactionRecords');
// controllers/groupChatController.js
// =============================================================================
// AZAMAN — GROUP CHAT CONTROLLER  (Master Sprint, 2026-05-27)
// =============================================================================
const logger = require('../src/config/logger');
const { withOwnStars } = require('../services/messageStarService');
const { visibleMessage, withCurrentQuotes } = require('../services/chat/messageView');
const { listGroupReads, GroupReadsUnavailable } = require('../services/groupReadCursorService');
const userBlocks = require('../services/userBlockService');
const privacy = require('../services/privacyChoices');
const { LOCAL_ID_REFUSAL, readLocalId } = require('../services/chat/sendOnce');
const { addTeamBadges } = require('../services/teamBadgeService');
const { withGroupActivity } = require('../services/groupActivityService');
const { timerOfGroup } = require('../services/chat/disappearing');

const SERVER_FAULT = 'Something went wrong. Try again.';

// A fault of the server, not something the caller did. Answered as a 500 so an
// app keeps the message and tries again, and never with the raw error text.
const isServerFault = (err) => String(err?.name).startsWith('PrismaClient')
    || err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError;

const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (err) {
        if (userBlocks.isCannotContact(err)) return userBlocks.refuse(res);
        if (err instanceof privacy.PrivacyError) return privacy.refuse(res, err);
        if (err?.name === 'GroupError') {
            return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        }
        if (isServerFault(err)) {
            logger.error({ err }, `[groupChatController] ${fn.name || 'h'}`);
            return res.status(500).json({ success: false, message: SERVER_FAULT });
        }
        logger.error(`[groupChatController] ${fn.name || 'h'}:`, err.message);
        res.status(400).json({
            success: false,
            ...(err.refusalCode ? { code: err.refusalCode } : {}),
            message: err.message,
        });
    }
};

exports.create = wrap(async function create(req, res) {
    const svc = req.app.get('groupChatService');
    const { name, description, avatarUrl, initialMemberIds = [], adminIds = [] } = req.body || {};
    const group = await svc.createGroup({
        creatorId: req.user.id,
        name, description, avatarUrl,
        initialMemberIds, adminIds,
    });
    res.status(201).json({ success: true, group });
});

exports.list = wrap(async function list(req, res) {
    const svc = req.app.get('groupChatService');
    const groups = await svc.listForUser(req.user.id);
    res.json({ success: true, groups: await withGroupActivity(req.app.get('prisma'), req.user.id, groups) });
});

exports.getDetail = wrap(async function getDetail(req, res) {
    const svc = req.app.get('groupChatService');
    const group = await svc.getDetail(req.user.id, req.params.id);
    if (!group) return res.status(404).json({ success: false, message: 'Group not found' });
    res.json({ success: true, group });
});

exports.update = wrap(async function update(req, res) {
    const svc = req.app.get('groupChatService');
    const group = await svc.updateGroup(req.user.id, req.params.id, req.body || {});
    res.json({ success: true, group });
});

exports.addMember = wrap(async function addMember(req, res) {
    const svc = req.app.get('groupChatService');
    const { userId, phone, role, vouch } = req.body || {};
    const member = await svc.addMember(req.user.id, req.params.id, {
        userId: userId ? Number(userId) : null,
        phone: phone || null,
        role,
        vouchPayload: vouch,
    });
    res.status(201).json({ success: true, member });
});

exports.removeMember = wrap(async function removeMember(req, res) {
    const svc = req.app.get('groupChatService');
    await svc.removeMember(req.user.id, req.params.id, Number(req.params.userId), req.body?.reason);
    res.json({ success: true });
});

exports.leave = wrap(async function leave(req, res) {
    const svc = req.app.get('groupChatService');
    await svc.leaveGroup(req.user.id, req.params.id);
    res.json({ success: true });
});

exports.setRole = wrap(async function setRole(req, res) {
    const svc = req.app.get('groupChatService');
    const { role } = req.body || {};
    const member = await svc.setRole(req.user.id, req.params.id, Number(req.params.userId), role);
    res.json({ success: true, member });
});

exports.listMessages = wrap(async function listMessages(req, res) {
    const svc = req.app.get('groupChatService');
    const result = await svc.listMessages({
        groupId: req.params.id,
        userId: req.user.id,
        cursor: req.query.cursor,
        limit: parseInt(req.query.limit, 10) || 30,
    });
    res.json({ success: true, ...result });
});

exports.sendMessage = wrap(async function sendMessage(req, res) {
    const key = readLocalId(req.body.localId);
    if (!key.ok) return res.status(400).json({ success: false, ...LOCAL_ID_REFUSAL });
    const svc = req.app.get('groupChatService');
    const msg = await svc.sendMessage({
        groupId: req.params.id,
        senderId: req.user.id,
        localId: key.localId,
        type: req.body.type || req.body.messageType,
        content: req.body.content,
        media: req.body.media,
        replyToId: req.body.replyToId,
        replyToText: req.body.replyToText,
        replyToSenderName: req.body.replyToSenderName,
        stickerAssetPath: req.body.stickerAssetPath,
        stickerIsAnimated: req.body.stickerIsAnimated,
    });
    res.status(201).json({ success: true, message: msg });
});

// ── PHASE 5 / Workstream D: Group-chat-first Susu initiation ──────────────

exports.initiateSusu = wrap(async function initiateSusu(req, res) {
    const svc = req.app.get('susuInitiationService');
    const { contributionUsdc, frequency, windowHours } = req.body;
    const susu = await svc.initiate({
        groupId: req.params.id,
        initiatorId: req.user.id,
        contributionUsdc,
        frequency,
        windowHours: windowHours != null ? Number(windowHours) : 72,
    });
    res.status(201).json({ success: true, susu });
});

exports.getInitiationStatus = wrap(async function getInitiationStatus(req, res) {
    const svc = req.app.get('susuInitiationService');
    const status = await svc.getInitiationStatus({
        groupId: req.params.id,
        viewerId: req.user.id,
    });
    res.json({ success: true, ...status });
});

exports.cancelInitiation = wrap(async function cancelInitiation(req, res) {
    const svc = req.app.get('susuInitiationService');
    const result = await svc.cancelInitiation({
        groupId: req.params.id,
        actorId: req.user.id,
    });
    res.json({ success: true, ...result });
});

// PHASE 6 / Phase 4 — vouch for an unvouched member during initiation.
exports.vouchMember = wrap(async function vouchMember(req, res) {
    const svc = req.app.get('susuInitiationService');
    const { targetUserId } = req.body;
    const result = await svc.vouchMember({
        groupId: req.params.id,
        voucherId: req.user.id,
        targetUserId: Number(targetUserId),
    });
    res.json({ success: true, ...result });
});

// ── PHASE 6 / Group Membership & Vouching ─────────────────────────────────
// These use the canonical envelope { success, data } / { success, message,
// errorCode } and map GroupError instances to their httpStatus + code.

function gjrFail(res, err) {
    if (userBlocks.isCannotContact(err)) return userBlocks.refuse(res);
    if (err instanceof privacy.PrivacyError) return privacy.refuse(res, err);
    if (err && err.name === 'GroupError') {
        return res.status(err.httpStatus || 400).json({
            success: false, message: err.message, errorCode: err.code,
            ...(err.fields ? { fields: err.fields } : {}),
        });
    }
    logger.error({ err: err }, '[groupChatController] gjr');
    return res.status(500).json({ success: false, message: 'Internal server error', errorCode: 'INTERNAL' });
}
const gjrWrap = (fn) => async (req, res) => { try { await fn(req, res); } catch (e) { gjrFail(res, e); } };

// POST /api/groups/:id/join-requests — member proposes one or more adds.
exports.proposeJoinRequests = gjrWrap(async function proposeJoinRequests(req, res) {
    const svc = req.app.get('groupJoinRequestService');
    const { targetUserIds, targetUserId, note } = req.body;
    const ids = Array.isArray(targetUserIds)
        ? targetUserIds
        : (targetUserId != null ? [targetUserId] : []);
    const result = await svc.propose({
        groupId: req.params.id,
        proposerId: req.user.id,
        targetUserIds: ids.map(Number),
        note: note || null,
    });
    res.status(201).json({ success: true, data: result });
});

// GET /api/groups/:id/join-requests — admin lists PENDING requests.
exports.listJoinRequests = gjrWrap(async function listJoinRequests(req, res) {
    const svc = req.app.get('groupJoinRequestService');
    const requests = await svc.listPending(req.params.id, req.user.id);
    res.json({ success: true, data: { requests } });
});

// POST /api/groups/:id/join-requests/:reqId/approve — admin approves.
exports.approveJoinRequest = gjrWrap(async function approveJoinRequest(req, res) {
    const svc = req.app.get('groupJoinRequestService');
    const result = await svc.approve(req.params.reqId, req.user.id);
    res.json({ success: true, data: result });
});

// POST /api/groups/:id/join-requests/:reqId/reject — admin rejects.
exports.rejectJoinRequest = gjrWrap(async function rejectJoinRequest(req, res) {
    const svc = req.app.get('groupJoinRequestService');
    const result = await svc.reject(req.params.reqId, req.user.id);
    res.json({ success: true, data: result });
});

// POST /api/groups/:id/members/direct — admin direct add within quota.
exports.directAddMember = gjrWrap(async function directAddMember(req, res) {
    const svc = req.app.get('groupJoinRequestService');
    const result = await svc.adminDirectAdd({
        groupId: req.params.id,
        adminId: req.user.id,
        targetUserId: Number(req.body.targetUserId ?? req.body.userId),
    });
    res.status(201).json({ success: true, data: result });
});

// GET /api/groups/:id/add-quota — admin's current usage + ceiling.
exports.getAddQuota = gjrWrap(async function getAddQuota(req, res) {
    const svc = req.app.get('groupJoinRequestService');
    const quota = await svc.getAddQuota(req.params.id, req.user.id);
    res.json({ success: true, data: quota });
});

// =============================================================================
// PHASE 6 / Premium Group Chat Features
// =============================================================================

exports.getGroupMessagesPaginated = async (req, res) => {
  const prisma = req.app.get('prisma');
  try {
    const { groupId } = req.params;
    const { cursor } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const userId = req.user.id;

    // Verify membership
    const member = await prisma.groupMember.findFirst({
      where: { groupId, userId, removedAt: null }
    });
    if (!member) return res.status(403).json({ error: 'Not a member' });

    const records = req.query.view === 'transactions';
    const query = {
      where: records ? { groupId, deletedAt: null, type: { in: transactionRecords.group } } : { groupId },
      take: limit,
      orderBy: records ? [{ createdAt: 'desc' }, { id: 'desc' }] : { createdAt: 'desc' },
      include: {
        sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
      }
    };

    if (cursor) {
      query.cursor = { id: cursor };
      query.skip = 1;
    }

    const messages = await prisma.groupMessage.findMany(query);
    await addTeamBadges(prisma, messages.map((m) => m.sender));
    const nextCursor = messages.length === limit ? messages[messages.length - 1].id : null;
    const own = await withOwnStars(prisma, 'group', userId, messages);

    res.json({
      success: true,
      messages: await withCurrentQuotes(prisma.groupMessage, { groupId }, own.map(visibleMessage)),
      nextCursor,
      ...(records ? { view: 'transactions' } : {}),
      disappearAfterSeconds: await timerOfGroup(prisma, groupId),
    });
  } catch (error) { res.status(500).json({ error: 'Server error' }); }
};

exports.getGroupReadStatus = async (req, res) => {
  const prisma = req.app.get('prisma');
  try {
    const { groupId } = req.params;
    const cursors = await listGroupReads({ prisma, groupId, userId: req.user.id });
    if (!cursors) return res.status(403).json({ error: 'Group membership required.' });
    res.json({ success: true, cursors });
  } catch (error) {
    if (error instanceof GroupReadsUnavailable) return res.status(503).json({ error: error.message });
    logger.error({ err: error }, '[groupChatController] getGroupReadStatus');
    res.status(500).json({ error: 'Server error' });
  }
};
