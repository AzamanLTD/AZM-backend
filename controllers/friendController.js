// controllers/friendController.js
// =============================================================================
// AZAMAN V3 — SOCIAL FRIEND SYSTEM CONTROLLER
//
// Handles user discovery, friend requests, and friend list management.
// Integrates with NotificationService for real-time friend request alerts.
// =============================================================================

const logger = require('../src/config/logger');
const { getReadPrisma } = require('../src/config/readReplica');
const NotificationService = require('../services/notificationService');
const { parsePagination, buildPageEnvelope, probeTake, splitProbe } = require('../utils/pagination');
const chatPreferenceService = require('../services/chatPreferenceService');
const { inboxPreview } = require('../services/chat/inboxPreview');
const userBlocks = require('../services/userBlockService');
const privacy = require('../services/privacyChoices');
const { takeAllowance } = require('../services/dailyAllowance');
const { isKnownTo } = require('../services/identity/knownPerson');
const { keptFor } = require('../services/onboarding/pastUsernames');
const { PENDING_IDENTITY, requiresIdentity } = require('../services/onboarding/registration');
const { closeFriendRoom } = require('../src/sockets/groupRoom');
const { teamBadgeOf, teamBadgesFor, addTeamBadges } = require('../services/teamBadgeService');
const { personName } = require('../services/names/personName');

// The names two friends gave each other are private to each: never in a row that
// goes out whole.
const NICKNAMES = { localNicknames: true };

// A block counts from the moment it is made, so it is read from the primary.
const primary = (req) => req.app.get('prisma') || getReadPrisma(req.app);

let notificationService;
function getNotificationService(req) {
    if (!notificationService) {
        const prisma = getReadPrisma(req.app);
        const io = req.app.get('socketio');
        notificationService = new NotificationService(prisma, io);
    }
    return notificationService;
}

// =============================================================================
// 1. SEARCH USERS — by username or Azaman ID
//
// GET /api/friends/search?q=<query>
// Returns matching users (excludes self, deleted accounts, sensitive fields,
// and anyone in a block with the caller, whoever made it)
// =============================================================================
exports.searchUsers = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const { q } = req.query;
        const userId = req.user.id;

        const input = typeof q === 'string' ? q.trim() : '';
        const query = input.replace(/^@/, '');
        if (query.length < 2) {
            return res.status(400).json({
                success: false,
                message: 'Search query must be at least 2 characters.'
            });
        }

        // A leading @ explicitly searches legacy handles, including numeric
        // ones. Never pass addresses, full names or LIKE patterns to Prisma.
        // Older handles may include dots and hyphens.
        if (!/^[a-zA-Z0-9_.-]{2,64}$/.test(query)) {
            return res.status(200).json({ success: true, users: [], count: 0 });
        }
        const azamanId = /^(?:AZM-)?(\d{9})$/i.exec(input)?.[1];

        const hidden = await userBlocks.hiddenUserIds(primary(req), userId);
        let users = [];

        if (azamanId) {
            const userById = await prisma.user.findUnique({
                where: { azamanId: `AZM-${azamanId}` },
                select: {
                    onboardingStep: true,
                    id: true,
                    username: true,
                    displayName: true,
                    profilePictureUrl: true,
                    tradesCompleted: true,
                    completionRate: true,
                    kycStatus: true,
                    isDeleted: true,
                    createdAt: true
                }
            });

            if (userById && !requiresIdentity(userById) && !userById.isDeleted && userById.id !== userId && !hidden.has(userById.id)) {
                users = [userById];
            }
        }

        // The whole of a name somebody left lately still finds them.
        const before = azamanId ? null : await keptFor(prisma, query);
        // An ID match is exclusive, including when hidden or absent. Prisma
        // contains and startsWith use LIKE, so handle underscores are literal.
        const usersByUsername = azamanId ? [] : await prisma.user.findMany({
            where: {
                onboardingStep: { not: PENDING_IDENTITY },
                AND: [
                    { id: { not: userId, ...(hidden.size > 0 ? { notIn: [...hidden] } : {}) } },
                    { isDeleted: false },
                    {
                        OR: [
                            { username: { contains: query.replace(/_/g, '\\_'), mode: 'insensitive' } },
                            ...(before ? [{ id: before }] : [])
                        ]
                    },
                    // A handle nobody chose is not something to browse: "me"
                    // would list strangers. A whole one still finds its owner.
                    {
                        OR: [
                            { username: { not: { startsWith: 'member\\_' } } },
                            { username: query.toLowerCase() },
                            ...(before ? [{ id: before }] : [])
                        ]
                    }
                ]
            },
            select: {
                id: true,
                username: true,
                displayName: true,
                profilePictureUrl: true,
                tradesCompleted: true,
                completionRate: true,
                kycStatus: true,
                createdAt: true
            },
            take: 20,
            orderBy: { username: 'asc' }
        });

        // Merge results (deduplicate)
        const userMap = new Map();
        [...users, ...usersByUsername].forEach(u => {
            if (!userMap.has(u.id)) {
                userMap.set(u.id, {
                    id: u.id,
                    username: u.username,
                    displayName: u.displayName,
                    profilePictureUrl: u.profilePictureUrl,
                    tradesCompleted: u.tradesCompleted,
                    completionRate: u.completionRate,
                    isVerified: u.kycStatus === 'VERIFIED',
                    memberSince: u.createdAt
                });
            }
        });

        // Check existing friendship status with each result
        const resultUsers = Array.from(userMap.values());
        const resultIds = resultUsers.map(u => u.id);

        const existingFriendships = await prisma.friendship.findMany({
            where: {
                OR: [
                    { requesterId: userId, addresseeId: { in: resultIds } },
                    { addresseeId: userId, requesterId: { in: resultIds } }
                ]
            },
            select: {
                requesterId: true,
                addresseeId: true,
                status: true
            }
        });

        // Map friendship statuses
        const friendshipMap = new Map();
        existingFriendships.forEach(f => {
            const otherUserId = f.requesterId === userId ? f.addresseeId : f.requesterId;
            friendshipMap.set(otherUserId, {
                status: f.status,
                isSender: f.requesterId === userId
            });
        });

        const badges = await teamBadgesFor(prisma, resultIds);
        const enrichedResults = resultUsers.map(u => ({
            ...u,
            teamBadge: badges.get(u.id) || null,
            friendshipStatus: friendshipMap.get(u.id)?.status || null,
            isFriendRequestSender: friendshipMap.get(u.id)?.isSender || false
        }));

        return res.status(200).json({
            success: true,
            users: enrichedResults,
            count: enrichedResults.length
        });

    } catch (error) {
        logger.error({ err: error }, '[searchUsers] error');
        return res.status(500).json({ success: false, message: 'Search failed.' });
    }
};

// =============================================================================
// 2. SEND FRIEND REQUEST
//
// POST /api/friends/request
// Body: { addresseeId, message }
// =============================================================================
exports.sendFriendRequest = async (req, res) => {
    const prisma = primary(req);
    const io = req.app.get('socketio');

    try {
        const { addresseeId, addresseeAzamanId, message } = req.body;
        const requesterId = req.user.id;

        // PHASE 6: accept either a legacy numeric addresseeId OR an Azaman ID
        // (the find-a-user flow only knows the public AZM-######### id, never
        // the numeric User.id). Resolve azamanId → numeric id here.
        let targetId;
        if (addresseeAzamanId) {
            if (!/^AZM-\d{9}$/.test(String(addresseeAzamanId).trim())) {
                return res.status(400).json({ success: false, message: 'Invalid Azaman ID.' });
            }
            const byAzaman = await prisma.user.findUnique({
                where: { azamanId: String(addresseeAzamanId).trim() },
                select: { id: true },
            });
            if (!byAzaman) {
                return res.status(404).json({ success: false, message: 'User not found.' });
            }
            targetId = byAzaman.id;
        } else {
            if (!addresseeId) {
                return res.status(400).json({ success: false, message: 'addresseeId or addresseeAzamanId is required.' });
            }
            targetId = parseInt(addresseeId);
        }

        if (targetId === requesterId) {
            return res.status(400).json({ success: false, message: 'You cannot add yourself as a friend.' });
        }

        // Check target user exists and is not deleted
        const targetUser = await prisma.user.findUnique({
            where: { id: targetId },
            select: { id: true, username: true, isDeleted: true }
        });

        if (!targetUser || targetUser.isDeleted) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        if (await userBlocks.isBlockedBetween(primary(req), requesterId, targetId)) {
            return userBlocks.refuse(res);
        }

        // Check for existing friendship (in either direction)
        const existing = await prisma.friendship.findFirst({
            where: {
                OR: [
                    { requesterId: requesterId, addresseeId: targetId },
                    { requesterId: targetId, addresseeId: requesterId }
                ]
            }
        });

        if (existing) {
            if (existing.status === 'ACCEPTED') {
                return res.status(409).json({ success: false, message: 'You are already friends with this user.' });
            }
            if (existing.status === 'PENDING') {
                return res.status(409).json({ success: false, message: 'A friend request already exists between you and this user.' });
            }
            if (existing.status === 'BLOCKED') {
                return res.status(403).json({ success: false, message: 'Unable to send friend request to this user.' });
            }
        }

        await privacy.assertMayRequestFriend(primary(req), requesterId, targetId);

        if (existing) {
            // If REJECTED, allow re-sending by updating the existing record
            if (existing.status === 'REJECTED') {
                const updated = await prisma.friendship.update({
                    where: { id: existing.id },
                    data: {
                        requesterId: requesterId,
                        addresseeId: targetId,
                        status: 'PENDING',
                        message: message || null
                    },
                    omit: NICKNAMES,
                    include: {
                        requester: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
                    }
                });

                await addTeamBadges(prisma, [updated.requester]);

                // Send notification
                await getNotificationService(req).sendNotification({
                    userId: targetId,
                    title: 'New Friend Request',
                    body: `${personName(updated.requester, 'Someone')} wants to be your friend${message ? `: "${message}"` : '.'}`,
                    category: 'SOCIAL',
                    actionPayload: {
                        route: '/friends/requests',
                        action: 'OPEN_FRIEND_REQUEST',
                        friendshipId: updated.id,
                        requesterId: String(requesterId)
                    }
                });

                // Real-time socket event
                if (io) {
                    io.to(`user_${targetId}`).emit('friend_request_received', {
                        friendshipId: updated.id,
                        requester: updated.requester,
                        message: message || null,
                        createdAt: updated.updatedAt
                    });
                }

                return res.status(200).json({
                    success: true,
                    message: 'Friend request re-sent.',
                    friendship: updated
                });
            }
        }

        // Create new friendship
        const requesterUser = await prisma.user.findUnique({
            where: { id: requesterId },
            select: { id: true, username: true, displayName: true, profilePictureUrl: true }
        });

        const friendship = await prisma.friendship.create({
            data: {
                requesterId: requesterId,
                addresseeId: targetId,
                message: message || null,
                status: 'PENDING'
            },
            include: {
                requester: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                addressee: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
            }
        });

        await addTeamBadges(prisma, [friendship.requester, friendship.addressee]);

        // Send notification to addressee
        await getNotificationService(req).sendNotification({
            userId: targetId,
            title: 'New Friend Request',
            body: `${personName(requesterUser)} wants to be your friend${message ? `: "${message}"` : '.'}`,
            category: 'SOCIAL',
            actionPayload: {
                route: '/friends/requests',
                action: 'OPEN_FRIEND_REQUEST',
                friendshipId: friendship.id,
                requesterId: String(requesterId)
            }
        });

        // Real-time socket event
        if (io) {
            io.to(`user_${targetId}`).emit('friend_request_received', {
                friendshipId: friendship.id,
                requester: friendship.requester,
                message: message || null,
                createdAt: friendship.createdAt
            });
        }

        return res.status(201).json({
            success: true,
            message: 'Friend request sent successfully.',
            friendship
        });

    } catch (error) {
        if (error instanceof privacy.PrivacyError) return privacy.refuse(res, error);
        logger.error({ err: error }, '[sendFriendRequest] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 3. GET PENDING FRIEND REQUESTS (incoming)
//
// GET /api/friends/requests
// =============================================================================
exports.getPendingRequests = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const userId = req.user.id;
        const page = parseInt(req.query.page, 10) || 1;
        const limit = parseInt(req.query.limit, 10) || 20;
        const skip = (page - 1) * limit;

        // A request from someone in a block with the caller waits unseen; it
        // shows again if the block is lifted.
        const hidden = await userBlocks.hiddenUserIds(primary(req), userId);
        const waiting = {
            addresseeId: userId,
            status: 'PENDING',
            ...(hidden.size > 0 ? { requesterId: { notIn: [...hidden] } } : {})
        };

        const [requests, total] = await Promise.all([
            prisma.friendship.findMany({
                where: waiting,
                omit: NICKNAMES,
                include: {
                    requester: {
                        select: {
                            id: true,
                            username: true,
                            displayName: true,
                            profilePictureUrl: true,
                            tradesCompleted: true,
                            completionRate: true,
                            kycStatus: true,
                            createdAt: true
                        }
                    }
                },
                orderBy: { createdAt: 'desc' },
                skip,
                take: limit
            }),
            prisma.friendship.count({ where: waiting })
        ]);

        await addTeamBadges(prisma, requests.map(r => r.requester));

        // Enrich with isVerified flag
        const enriched = requests.map(r => ({
            ...r,
            requester: {
                ...r.requester,
                isVerified: r.requester.kycStatus === 'VERIFIED'
            }
        }));

        return res.status(200).json({
            success: true,
            requests: enriched,
            total,
            page,
            limit
        });

    } catch (error) {
        logger.error({ err: error }, '[getPendingRequests] error');
        return res.status(500).json({ success: false, message: 'Failed to fetch requests.' });
    }
};

// =============================================================================
// 4. GET SENT FRIEND REQUESTS (outgoing)
//
// GET /api/friends/requests/sent
// =============================================================================
exports.getSentRequests = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const userId = req.user.id;

        const requests = await prisma.friendship.findMany({
            where: {
                requesterId: userId,
                status: 'PENDING'
            },
            omit: NICKNAMES,
            include: {
                addressee: {
                    select: {
                        id: true,
                        username: true,
                        displayName: true,
                        profilePictureUrl: true,
                        tradesCompleted: true,
                        completionRate: true,
                        kycStatus: true
                    }
                }
            },
            orderBy: { createdAt: 'desc' }
        });
        await addTeamBadges(prisma, requests.map(r => r.addressee));

        return res.status(200).json({
            success: true,
            requests
        });

    } catch (error) {
        logger.error({ err: error }, '[getSentRequests] error');
        return res.status(500).json({ success: false, message: 'Failed to fetch sent requests.' });
    }
};

// =============================================================================
// 5. ACCEPT FRIEND REQUEST
//
// PUT /api/friends/request/:id/accept
// =============================================================================
exports.acceptFriendRequest = async (req, res) => {
    const prisma = primary(req);
    const io = req.app.get('socketio');

    try {
        const { id } = req.params;
        const userId = req.user.id;

        const friendship = await prisma.friendship.findUnique({
            where: { id },
            include: {
                requester: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                addressee: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
            }
        });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Friend request not found.' });
        }

        if (friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'You can only accept requests sent to you.' });
        }

        if (friendship.status !== 'PENDING') {
            return res.status(409).json({ success: false, message: `Request is already ${friendship.status.toLowerCase()}.` });
        }

        if (await userBlocks.isBlockedBetween(primary(req), userId, friendship.requesterId)) {
            return userBlocks.refuse(res);
        }

        const updated = await prisma.friendship.update({
            where: { id },
            data: { status: 'ACCEPTED' },
            omit: NICKNAMES,
            include: {
                requester: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
                addressee: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } }
            }
        });

        await addTeamBadges(prisma, [updated.requester, updated.addressee]);

        // Notify the requester that their request was accepted
        await getNotificationService(req).sendNotification({
            userId: friendship.requesterId,
            title: 'Friend Request Accepted',
            body: `${personName(friendship.addressee)} accepted your friend request! You can now chat.`,
            category: 'SOCIAL',
            actionPayload: {
                route: `/friends/chat/${friendship.id}`,
                action: 'OPEN_FRIEND_CHAT',
                friendshipId: friendship.id,
                friendId: String(userId)
            }
        });

        // Real-time event to requester
        if (io) {
            io.to(`user_${friendship.requesterId}`).emit('friend_request_accepted', {
                friendshipId: friendship.id,
                friend: updated.addressee
            });
        }

        return res.status(200).json({
            success: true,
            message: 'Friend request accepted.',
            friendship: updated
        });

    } catch (error) {
        logger.error({ err: error }, '[acceptFriendRequest] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 6. REJECT FRIEND REQUEST
//
// PUT /api/friends/request/:id/reject
// =============================================================================
exports.rejectFriendRequest = async (req, res) => {
    const prisma = primary(req);

    try {
        const { id } = req.params;
        const userId = req.user.id;

        const friendship = await prisma.friendship.findUnique({ where: { id } });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Friend request not found.' });
        }

        if (friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'You can only reject requests sent to you.' });
        }

        if (friendship.status !== 'PENDING') {
            return res.status(409).json({ success: false, message: `Request is already ${friendship.status.toLowerCase()}.` });
        }

        const updated = await prisma.friendship.update({
            where: { id },
            data: { status: 'REJECTED' },
            omit: NICKNAMES
        });

        return res.status(200).json({
            success: true,
            message: 'Friend request rejected.',
            friendship: updated
        });

    } catch (error) {
        logger.error({ err: error }, '[rejectFriendRequest] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 7. GET FRIENDS LIST (accepted friendships)
//
// GET /api/friends?cursor=<friendshipId>&limit=20
//
// Phase I:
//   - Cursor pagination by Friendship.id (UUID), order by Friendship.updatedAt
//     DESC. Note that updatedAt is mutated by every direct message and peer
//     transfer (directMessageController + friendSocketService + peerTransferController),
//     so a friend whose updatedAt bumps mid-pagination can be skipped or
//     duplicated across pages. Friend-list scale (rarely > 1 page) makes this
//     a non-issue in practice; flagged here for future readers.
//   - The N+1 latestMessage / unreadCount loop is replaced with two batched
//     aggregations: one Prisma `findMany` with `distinct: ['friendshipId']`
//     for latest messages, and one `groupBy` for unread counts. Two queries
//     total instead of 2*N.
//   - Friend payload is an explicit projection (id, username, profilePictureUrl,
//     tradesCompleted, completionRate, kycStatus, isVerified). Same fields the
//     old `select` returned; only the spread-style construction changed.
// =============================================================================
exports.getFriends = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const userId = req.user.id;
        const { take, cursor, mode, page } = parsePagination(req.query);

        const fetchedFriendships = await prisma.friendship.findMany({
            where: {
                status: 'ACCEPTED',
                OR: [
                    { requesterId: userId },
                    { addresseeId: userId }
                ]
            },
            include: {
                requester: {
                    select: {
                        id: true,
                        username: true,
                        displayName: true,
                        profilePictureUrl: true,
                        tradesCompleted: true,
                        completionRate: true,
                        positiveReviews: true,
                        negativeReviews: true,
                        kycStatus: true,
                        role: true
                    }
                },
                addressee: {
                    select: {
                        id: true,
                        username: true,
                        displayName: true,
                        profilePictureUrl: true,
                        tradesCompleted: true,
                        completionRate: true,
                        positiveReviews: true,
                        negativeReviews: true,
                        kycStatus: true,
                        role: true
                    }
                }
            },
            orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
            take: probeTake(take),
            ...(cursor ? { cursor: { id: String(cursor) }, skip: 1 } : {})
        });
        const { rows: friendships, more } = splitProbe(fetchedFriendships, take);

        // ── Two-query enrichment (was 2N before Phase I) ──────────────────
        let enriched = [];
        if (friendships.length > 0) {
            const friendshipIds = friendships.map(f => f.id);

            // distinct on friendshipId returns one row per friendship — the
            // newest, because we order by createdAt DESC. Postgres uses
            // DirectMessage_friendshipId_createdAt_idx for this.
            const visible = { deletedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] };
            const latestMessagesPromise = prisma.directMessage.findMany({
                where: { friendshipId: { in: friendshipIds }, ...visible },
                orderBy: [{ friendshipId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
                distinct: ['friendshipId'],
                select: {
                    friendshipId: true,
                    content: true,
                    messageType: true,
                    expiresAt: true,
                    disappearAfterSeconds: true,
                    createdAt: true,
                    senderId: true
                }
            });

            // groupBy aggregates unread counts in a single query.
            const unreadCountsPromise = prisma.directMessage.groupBy({
                by: ['friendshipId'],
                where: {
                    friendshipId: { in: friendshipIds },
                    ...visible,
                    receiverId: userId,
                    isRead: false
                },
                _count: { _all: true }
            });

            // The caller's own mute / archive per chat: one query for the page.
            const preferencesPromise = chatPreferenceService.preferencesFor(
                prisma, userId, 'friendshipId', friendshipIds
            );

            // Only the caller's own blocks: nothing says that a friend blocked them.
            const blockedPromise = userBlocks.blockedByMe(
                primary(req), userId, friendships.map(f => (f.requesterId === userId ? f.addresseeId : f.requesterId))
            );

            const badgesPromise = teamBadgesFor(
                prisma, friendships.map(f => (f.requesterId === userId ? f.addresseeId : f.requesterId))
            );

            const [latestMessages, unreadCounts, preferences, blockedByMe, badges] = await Promise.all([
                latestMessagesPromise,
                unreadCountsPromise,
                preferencesPromise,
                blockedPromise,
                badgesPromise
            ]);

            const latestByFriendship = new Map(latestMessages.map(m => [m.friendshipId, m]));
            const unreadByFriendship = new Map(unreadCounts.map(u => [u.friendshipId, u._count._all]));

            // ── Phase UI-7 (2026-05-27): batched trust-metric aggregates ─────
            // Compute the GLOBAL completedTransactions count per friend in
            // four indexed groupBy queries (independent of N — page-size of
            // 20 still costs 4 queries, not 4×N). Sums:
            //   tradesCompleted               (already on the User row)
            //   PeerTransfer status=COMPLETED (sent OR received by friend)
            //   Ticket       status=CLOSED   (creator OR counterparty)
            // Each Map keys by friend.id so the per-row enrichment is O(1).
            const friendIds = friendships
                .map(f => (f.requesterId === userId ? f.addresseeId : f.requesterId))
                .filter(id => Number.isInteger(id));

            let transferSentByFriend = new Map();
            let transferReceivedByFriend = new Map();
            let ticketCreatedByFriend = new Map();
            let ticketCounterByFriend = new Map();

            if (friendIds.length > 0) {
                const [
                    sentTransfers,
                    receivedTransfers,
                    createdTickets,
                    counterTickets
                ] = await Promise.all([
                    prisma.peerTransfer.groupBy({
                        by: ['senderId'],
                        where: { senderId: { in: friendIds }, status: 'COMPLETED' },
                        _count: { _all: true }
                    }).catch(() => []),
                    prisma.peerTransfer.groupBy({
                        by: ['receiverId'],
                        where: { receiverId: { in: friendIds }, status: 'COMPLETED' },
                        _count: { _all: true }
                    }).catch(() => []),
                    prisma.ticket.groupBy({
                        by: ['creatorId'],
                        where: { creatorId: { in: friendIds }, status: 'CLOSED' },
                        _count: { _all: true }
                    }).catch(() => []),
                    prisma.ticket.groupBy({
                        by: ['counterpartyId'],
                        where: { counterpartyId: { in: friendIds }, status: 'CLOSED' },
                        _count: { _all: true }
                    }).catch(() => [])
                ]);

                transferSentByFriend = new Map(
                    sentTransfers.map(t => [t.senderId, t._count._all])
                );
                transferReceivedByFriend = new Map(
                    receivedTransfers.map(t => [t.receiverId, t._count._all])
                );
                ticketCreatedByFriend = new Map(
                    createdTickets.map(t => [t.creatorId, t._count._all])
                );
                ticketCounterByFriend = new Map(
                    counterTickets.map(t => [t.counterpartyId, t._count._all])
                );
            }

            enriched = friendships.map(f => {
                const friend = f.requesterId === userId ? f.addressee : f.requester;
                const latest = latestByFriendship.get(f.id);

                // Phase UI-7: trust signals computed from the batched maps.
                const transfersCount =
                    (transferSentByFriend.get(friend.id) || 0) +
                    (transferReceivedByFriend.get(friend.id) || 0);
                const ticketsCount =
                    (ticketCreatedByFriend.get(friend.id) || 0) +
                    (ticketCounterByFriend.get(friend.id) || 0);
                const completedTransactions =
                    (friend.tradesCompleted || 0) + transfersCount + ticketsCount;

                const reviewTotal =
                    (friend.positiveReviews || 0) + (friend.negativeReviews || 0);
                const rating = reviewTotal === 0
                    ? null
                    : Number((((friend.positiveReviews || 0) / reviewTotal) * 5).toFixed(1));

                const isVerifiedVendor =
                    friend.role === 'VENDOR' && friend.kycStatus === 'VERIFIED';

                return {
                    friendshipId: f.id,
                    id: f.id, // for cursor envelope
                    friend: {
                        id: friend.id,
                        username: friend.username,
                        displayName: friend.displayName,
                        profilePictureUrl: friend.profilePictureUrl,
                        teamBadge: badges.get(friend.id) || null,
                        tradesCompleted: friend.tradesCompleted,
                        completionRate: friend.completionRate,
                        // kycStatus retained for FE consumers that distinguish
                        // PENDING vs REJECTED vs VERIFIED. isVerified is the
                        // derived boolean for callers that only need the dot.
                        kycStatus: friend.kycStatus,
                        isVerified: friend.kycStatus === 'VERIFIED',
                        // Phase UI-7: chat-list trust signals so the row can
                        // render the same metric the chat AppBar surfaces.
                        role: friend.role,
                        completedTransactions,
                        rating,
                        isVerifiedVendor
                    },
                    latestMessage: latest ? {
                        ...inboxPreview(latest, true),
                        createdAt: latest.createdAt,
                        isFromMe: latest.senderId === userId,
                    } : null,
                    unreadCount: unreadByFriendship.get(f.id) || 0,
                    // The name the caller gave this friend, seen by nobody else.
                    nickname: f.localNicknames?.[String(userId)] || null,
                    // The caller's own choices for this chat (2026-12-08).
                    muted: (preferences.get(f.id) || chatPreferenceService.NONE).muted,
                    archived: (preferences.get(f.id) || chatPreferenceService.NONE).archived,
                    blockedByMe: blockedByMe.has(friend.id),
                    friendSince: f.createdAt
                };
            });
        }

        const envelope = buildPageEnvelope(enriched, take, mode, page, undefined, { more });

        return res.status(200).json({
            success: true,
            friends: enriched,
            count: enriched.length,
            ...envelope
        });

    } catch (error) {
        logger.error({ err: error }, '[getFriends] error');
        return res.status(500).json({ success: false, message: 'Failed to fetch friends.' });
    }
};

// =============================================================================
// 8. REMOVE FRIEND
//
// DELETE /api/friends/:id
// =============================================================================
exports.removeFriend = async (req, res) => {
    const prisma = primary(req);

    try {
        const { id } = req.params;
        const userId = req.user.id;

        const friendship = await prisma.friendship.findUnique({ where: { id } });

        if (!friendship) {
            return res.status(404).json({ success: false, message: 'Friendship not found.' });
        }

        // Only participants can remove the friendship
        if (friendship.requesterId !== userId && friendship.addresseeId !== userId) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        // The row IS the block: deleting it would let the blocked person
        // clear it and send a new request.
        if (friendship.status === 'BLOCKED') {
            return res.status(403).json({ success: false, message: 'This friendship cannot be removed.' });
        }

        // Becoming friends again later must not bring back a place on a close
        // friends list that nobody chose again.
        const { requesterId, addresseeId } = friendship;
        await prisma.$transaction([
            prisma.friendship.delete({ where: { id } }),
            prisma.storyCloseFriend.deleteMany({
                where: { OR: [{ userId: requesterId, friendId: addresseeId }, { userId: addresseeId, friendId: requesterId }] },
            }),
        ]);
        closeFriendRoom(req.app.get('socketio'), id);

        return res.status(200).json({
            success: true,
            message: 'Friend removed successfully.'
        });

    } catch (error) {
        logger.error({ err: error }, '[removeFriend] error');
        return res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================================================
// 9. GET FRIEND PROFILE (detailed view for request review)
//
// GET /api/friends/profile/:userId
// =============================================================================
exports.getFriendProfile = async (req, res) => {
    const prisma = getReadPrisma(req.app);

    try {
        const targetId = parseInt(req.params.userId);
        if (isNaN(targetId)) {
            return res.status(400).json({ success: false, message: 'Invalid user ID.' });
        }

        const user = await prisma.user.findUnique({
            where: { id: targetId },
            select: {
                id: true,
                username: true,
                displayName: true,
                profilePictureUrl: true,
                bio: true,
                tradesCompleted: true,
                completionRate: true,
                positiveReviews: true,
                negativeReviews: true,
                kycStatus: true,
                loyaltyTier: true,
                createdAt: true,
                isDeleted: true
            }
        });

        // Someone in a block with the caller reads as nobody, whoever made it.
        if (!user || user.isDeleted || await userBlocks.isBlockedBetween(primary(req), req.user.id, targetId)) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        // A stranger shows what people search shows, and only so many a day.
        const known = targetId === req.user.id || await isKnownTo(primary(req), req.user.id, targetId);
        if (!known && !(await takeAllowance('strangerProfiles', req.user.id))) {
            return res.status(429).json({ success: false, code: 'TOO_MANY_PROFILES', message: 'You have opened many profiles today. Try again tomorrow.' });
        }

        // What stands between the two, so the page offers the one right thing:
        // write to them, answer their request, or ask.
        const tie = targetId === req.user.id ? null : await primary(req).friendship.findFirst({
            where: { OR: [
                { requesterId: req.user.id, addresseeId: targetId },
                { requesterId: targetId, addresseeId: req.user.id },
            ] },
            select: { id: true, status: true, requesterId: true },
        });

        return res.status(200).json({
            success: true,
            friendship: tie && ['ACCEPTED', 'PENDING'].includes(tie.status)
                ? { id: tie.id, status: tie.status, sentByMe: tie.requesterId === req.user.id }
                : null,
            profile: {
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                profilePictureUrl: user.profilePictureUrl,
                bio: user.bio,
                teamBadge: await teamBadgeOf(prisma, user.id),
                tradesCompleted: user.tradesCompleted,
                completionRate: user.completionRate,
                positiveReviews: user.positiveReviews,
                negativeReviews: known ? user.negativeReviews : null,
                isVerified: user.kycStatus === 'VERIFIED',
                loyaltyTier: known ? user.loyaltyTier : null,
                memberSince: known ? user.createdAt : null
            }
        });

    } catch (error) {
        logger.error({ err: error }, '[getFriendProfile] error');
        return res.status(500).json({ success: false, message: 'Failed to fetch profile.' });
    }
};
