'use strict';

const { randomUUID, createHash } = require('node:crypto');
const { z } = require('zod');
const logger = require('../src/config/logger');
const { REFUSAL, pushIsUnwanted } = require('../services/userBlockService');

const active = { isDeleted: false, banStatus: 'ACTIVE' };
const phonePrompt = {
    title: 'Verify your phone number',
    body: 'Add and verify your phone number in Settings so your contacts can find you on Azaman.',
};
const words = (max) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+$/u);
const draft = z.strictObject({
    audience: z.enum(['ALL', 'MISSING_PHONE']),
    title: words(100).optional(),
    body: words(500).optional(),
});
const publish = draft.extend({ campaignId: z.string().uuid() });
const targetType = 'ANNOUNCEMENT';
const digest = (notice) => createHash('sha256').update(JSON.stringify(notice)).digest('hex');
const fail = (status, code, message) => { throw new NoticeError(status, code, message); };
class NoticeError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function route(action) {
    return async (req, res) => {
        try {
            const actor = Number(req.user?.id);
            if (!Number.isSafeInteger(actor) || actor <= 0) return res.status(401).json({ success: false });
            const result = await action(req.app.get('prisma'), actor, req);
            return res.json({ success: true, ...result });
        } catch (error) {
            if (error instanceof z.ZodError) return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'Check the required fields.' });
            if (error instanceof NoticeError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
            logger.error({ code: error?.code }, 'Could not save a notification request');
            return res.status(503).json({ success: false, message: 'Notifications are currently unavailable.' });
        }
    };
}

function readNotice(input) {
    const { audience, title, body } = input;
    if (audience === 'MISSING_PHONE') return { audience, ...phonePrompt };
    if (!title || !body) fail(400, 'INVALID_INPUT', 'Add a title and message.');
    return { audience, title, body };
}

exports.previewAnnouncement = route(async (db, actorId, req) => {
    const notice = readNotice(draft.parse(req.body));
    const count = await db.user.count({ where: notice.audience === 'ALL' ? active : {
        ...active, OR: [{ phoneVerified: false }, { phoneNumber: null }, { phoneNumber: '' }],
    } });
    const campaignId = randomUUID();
    // Bind confirmation to the reviewed text and admin without retaining drafts.
    await db.auditLog.create({ data: {
        id: campaignId, actorId, action: 'PREVIEW_ANNOUNCEMENT', targetType, targetId: campaignId,
        metadata: { digest: digest(notice), count, audience: notice.audience },
    } });
    return { ...notice, campaignId, count };
});

const reviewAgain = () => fail(409, 'REVIEW_REQUIRED', 'Review the announcement and current audience again.');

exports.publishAnnouncement = route(async (db, actorId, req) => {
    const input = publish.parse(req.body);
    const notice = readNotice(input);
    const { campaignId } = input;
    return db.$transaction(async (tx) => {
        // Concurrent retries must not deliver a second copy, even after a
        // recipient dismisses theirs or someone new joins the audience.
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${'announcement:' + campaignId}))`;
        const preview = await tx.auditLog.findUnique({ where: { id: campaignId } });
        if (preview?.actorId !== actorId || preview.action !== 'PREVIEW_ANNOUNCEMENT' ||
            preview.metadata?.digest !== digest(notice)) reviewAgain();
        const published = await tx.auditLog.findFirst({
            where: { actorId, action: 'PUBLISH_ANNOUNCEMENT', targetType, targetId: campaignId },
        });
        if (published) return { ...notice, campaignId, count: 0, alreadyPublished: true, originalCount: published.metadata.count };
        if (Date.now() - preview.createdAt.getTime() > 15 * 60 * 1000 || !preview.metadata.count) reviewAgain();
        const missing = notice.audience === 'MISSING_PHONE';
        const type = missing ? 'VERIFY_PHONE' : 'ANNOUNCEMENT';
        // A single insert keeps the audience in PostgreSQL. This is an in-app
        // announcement, not a burst of push calls to every device.
        const count = await tx.$executeRaw`
            INSERT INTO "Notification" (id, "userId", title, body, category, "actionPayload", "createdAt", "updatedAt")
            SELECT gen_random_uuid()::text, id, ${notice.title}, ${notice.body}, 'SYSTEM',
                jsonb_build_object('type', ${type}::text), NOW(), NOW()
            FROM "User"
            WHERE "isDeleted" = false AND "banStatus" = 'ACTIVE'
              AND (NOT ${missing}::boolean OR NOT "phoneVerified" OR "phoneNumber" IS NULL OR "phoneNumber" = '')`;
        if (count !== preview.metadata.count) reviewAgain();
        await tx.auditLog.create({ data: {
            actorId, action: 'PUBLISH_ANNOUNCEMENT', targetType, targetId: campaignId,
            metadata: { ...notice, count },
        } });
        return { ...notice, campaignId, count };
    });
});

const deny = () => fail(REFUSAL.status, REFUSAL.code, REFUSAL.message);
const reminder = 'RECEIVING_METHOD_REMINDER';

exports.remindFriend = route(async (db, actorId, req) => {
    const friendshipId = z.string().min(1).max(100).parse(req.params.friendshipId);
    const record = await db.$transaction(async (tx) => {
        const [friend] = await tx.$queryRaw`SELECT "requesterId", "addresseeId" FROM "Friendship"
            WHERE id=${friendshipId} AND status='ACCEPTED'
            AND ${actorId}::int IN ("requesterId","addresseeId") FOR SHARE`;
        if (!friend) deny();
        const other = friend.requesterId === actorId ? friend.addresseeId : friend.requesterId;
        if (other === actorId || !Number.isSafeInteger(other) || other < 1) deny();
        // Serialize the daily budgets for both parties in deterministic order.
        for (const id of [actorId, other].sort((a, b) => a - b)) {
            await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${'method-reminder:' + id}))`;
        }
        const sender = await tx.user.findFirst({ where: { ...active, id: actorId }, select: { username: true } });
        const recipient = await tx.user.findFirst({ where: { ...active, id: other },
            select: { externalReceivingMethod: { select: { ownerId: true } } } });
        if (!sender || !recipient || await tx.userBlock.findFirst({ where: { OR: [
            { blockerId: actorId, blockedId: other }, { blockerId: other, blockedId: actorId },
        ] }, select: { id: true } })) deny();
        if (recipient.externalReceivingMethod) fail(409, 'METHOD_ALREADY_ADDED', 'Receiving details are now available. Try sending again.');
        const targetId = String(other);
        const recent = { action: reminder, targetType: 'USER', createdAt: { gte: new Date(Date.now() - 86400000) } };
        if (await tx.auditLog.findFirst({ where: { ...recent, actorId, targetId }, select: { id: true } }) ||
            await tx.auditLog.count({ where: { ...recent, actorId } }) >= 5 ||
            await tx.auditLog.count({ where: { ...recent, targetId } }) >= 3) {
            fail(429, 'PHONE_REMINDER_LIMITED', 'Please wait before sending another reminder.');
        }
        await tx.auditLog.create({ data: { actorId, action: reminder, targetType: 'USER', targetId } });
        const name = /^[A-Za-z0-9_]{3,30}$/.test(sender.username) ? '@' + sender.username : 'A friend';
        return tx.notification.create({ data: {
            userId: other, category: 'SYSTEM', actionPayload: { type: 'ADD_RECEIVING_METHOD' },
            title: 'Add your receiving details',
            body: name + ' wants to send you money. Tap to add your receiving details. No money has been sent.',
        } });
    });
    try {
        const notifier = req.app.get('notificationService');
        if (notifier && !await pushIsUnwanted(db, record.userId, actorId)) {
            await notifier.announce({ ...record, pushBody: 'Open Azaman to review a reminder from a friend.' });
        }
    } catch {
        logger.warn('A saved receiving reminder could not be announced');
    }
    return {};
});
