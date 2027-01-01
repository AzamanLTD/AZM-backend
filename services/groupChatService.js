// services/groupChatService.js
// =============================================================================
// AZAMAN — GROUP CHAT SERVICE  (Master Sprint, 2026-05-27)
//
// Group chat infrastructure that supports both casual social groups and
// Susu-enabled groups. Casual groups have no special restrictions; once a
// SusuGroup is bound to a GroupChat, member invites must come with two
// VouchRecord entries (inviter + a second existing member).
//
// Socket emissions: groups have a room `group_${groupId}`. Members join
// the room on connect (handled in server.js socket handler bridge).
// =============================================================================

const { readMediaDimensions, withMediaDimensions } = require('./chat/mediaDimensions');
const { GroupError, GroupErrorCodes: CODES } = require('./groups/errors');
const { normalizeE164, hashPhone } = require('./identity/phoneHash');
const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');
const chatPreferenceService = require('./chatPreferenceService');
const { checkOrdinaryMessage } = require('./ordinaryChatMessage');
const { findSent, createOnce } = require('./chat/sendOnce');
const { pushGroupMessage } = require('./chatOfflinePush');
const { announceGroupActivity } = require('./groupActivityService');
const { withOwnStars } = require('./messageStarService');
const { visibleMessage, withCurrentQuotes } = require('./chat/messageView');
const { bindMentions } = require('./chat/groupMentions');
const { evictFromGroupRoom } = require('../src/sockets/groupRoom');
const { CannotContactError, assertCanContact, hiddenUserIds } = require('./userBlockService');
const { addTeamBadges } = require('./teamBadgeService');
const { THING, assertName } = require('./names/nameGuard');
const { assertMayAddToGroup } = require('./privacyChoices');
const { isOurMedia, REFUSED: OUTSIDE } = require('./ourMedia');
const { previewFor } = require('./messagePreview');
const { groupExpiry, timerOfGroup } = require('./chat/disappearing');

const MAX_GROUP_MEMBERS = 256;
const MAX_GROUP_ADMINS = 2; // the brief: "1 or 2 Admins"

// Someone in the group now: not removed, and their account still exists.
const ACTIVE = Object.freeze({ removedAt: null, user: { isDeleted: false } });

const notMember = () => new GroupError(CODES.NOT_A_MEMBER, 'Not a group member', 403);
const noSuchMember = () => new GroupError(CODES.MEMBER_NOT_FOUND, 'Member not found', 404);
const noSuchPerson = () => new GroupError(CODES.MEMBER_NOT_FOUND, 'That person is no longer on Azaman.', 404);
const groupFull = () => new GroupError(CODES.GROUP_FULL, `A group can have at most ${MAX_GROUP_MEMBERS} people.`, 409);
const tooManyAdmins = () => new GroupError(CODES.TOO_MANY_ADMINS, `A group can have at most ${MAX_GROUP_ADMINS} admins.`, 409);
const invalid = (message) => new GroupError(CODES.INVALID_GROUP, message, 400);

function cleanName(raw) {
    const name = typeof raw === 'string' ? raw.trim().slice(0, 80) : '';
    if (!name) throw invalid('Group name required');
    return name;
}

// `stored` is the picture the group has now: sent back unchanged, it stays.
function cleanPicture(raw, stored = null) {
    if (!raw) return null;
    if (raw === stored) return raw;
    if (typeof raw !== 'string' || raw.length > 2048 || !/^https:\/\//i.test(raw)) {
        throw invalid('Choose another picture for the group.');
    }
    if (!isOurMedia(raw)) throw invalid(OUTSIDE.message);
    return raw;
}

function cleanIds(raw) {
    const ids = Array.isArray(raw) ? raw.map(Number) : [NaN];
    if (ids.some((id) => !Number.isInteger(id) || id <= 0 || id > 2147483647)) {
        throw invalid('Choose the people to add again.');
    }
    return ids;
}

class GroupChatService {
    constructor(prisma, io, notificationService) {
        this.prisma = prisma;
        this.io = io;
        this.notificationService = notificationService;
    }

    // =========================================================================
    // GROUP LIFECYCLE
    // =========================================================================

    async createGroup({ creatorId, name, description, avatarUrl, initialMemberIds = [], adminIds = [] }) {
        const groupName = cleanName(name);
        await assertName(this.prisma, { name: groupName, kind: THING, userId: creatorId });
        const picture = cleanPicture(avatarUrl);
        const memberSet = new Set([creatorId, ...cleanIds(initialMemberIds)]);
        const adminSet = new Set([creatorId, ...cleanIds(adminIds).filter((id) => memberSet.has(id))]);
        if (memberSet.size > MAX_GROUP_MEMBERS) throw groupFull();
        if (adminSet.size > MAX_GROUP_ADMINS) throw tooManyAdmins();
        // Being put into a new group is contact. A group the two already share
        // goes on as before.
        if (memberSet.size > 1) {
            const hidden = await hiddenUserIds(this.prisma, creatorId);
            if ([...memberSet].some((id) => hidden.has(id))) throw new CannotContactError();
            const others = [...memberSet].filter((id) => id !== creatorId);
            const found = await this.prisma.user.findMany({
                where: { id: { in: others }, isDeleted: false }, select: { id: true },
            });
            if (found.length < others.length) {
                throw new GroupError(CODES.MEMBER_NOT_FOUND, 'Someone you chose is no longer on Azaman. Choose the people again.', 404);
            }
            await assertMayAddToGroup(this.prisma, creatorId, [...memberSet]);
        }

        const group = await this.prisma.groupChat.create({
            data: {
                name: groupName,
                description: description ? String(description).slice(0, 280) : null,
                avatarUrl: picture,
                createdById: creatorId,
                members: {
                    create: Array.from(memberSet).map((uid) => ({
                        userId: uid,
                        role: adminSet.has(uid) ? 'ADMIN' : 'MEMBER',
                    })),
                },
            },
            include: {
                members: { include: { user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } } },
            },
        });

        await addTeamBadges(this.prisma, group.members.map((m) => m.user));

        // System message
        await this._systemMessage(group.id, 'Group created', { kind: 'GROUP_CREATED' });

        // Notify all initial members (skip creator)
        for (const uid of memberSet) {
            if (uid === creatorId) continue;
            this._notifyAdded(uid, group, creatorId);
        }
        this._tellChanged(group.id, [...memberSet]);

        return group;
    }

    async listForUser(userId) {
        const groups = await this.prisma.groupChat.findMany({
            where: { members: { some: { userId, removedAt: null } } },
            include: {
                members: {
                    where: ACTIVE,
                    include: { user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
                },
                susuGroup: true,
                _count: { select: { messages: true } },
            },
            orderBy: { updatedAt: 'desc' },
        });
        await addTeamBadges(this.prisma, groups.flatMap((g) => g.members.map((m) => m.user)));
        // The caller's own mute / archive per group (2026-12-08): one query.
        const preferences = await chatPreferenceService.preferencesFor(
            this.prisma, userId, 'groupId', groups.map((g) => g.id),
        );
        return groups.map((g) => {
            const flags = preferences.get(g.id) || chatPreferenceService.NONE;
            return { ...g, muted: flags.muted, archived: flags.archived };
        });
    }

    async getDetail(userId, groupId) {
        const group = await this.prisma.groupChat.findUnique({
            where: { id: groupId },
            include: {
                members: {
                    where: ACTIVE,
                    include: { user: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
                },
                susuGroup: {
                    include: {
                        members: true,
                        cycles: { orderBy: { cycleNumber: 'asc' } },
                    },
                },
            },
        });
        if (!group) return null;
        if (!group.members.some((m) => m.userId === userId && !m.removedAt)) return null;
        await addTeamBadges(this.prisma, group.members.map((m) => m.user));
        // Names for the notes in the chat ("ama left"): people who are no
        // longer members, and nothing about them but the name.
        const former = await this.prisma.groupMember.findMany({
            where: { groupId, removedAt: { not: null }, user: { isDeleted: false } },
            select: { userId: true, user: { select: { id: true, username: true, displayName: true } } },
        });
        return { ...group, formerMembers: former };
    }

    async updateGroup(actorId, groupId, patch) {
        await this._assertAdmin(actorId, groupId);
        const data = {};
        if (patch.name !== undefined && patch.name !== null) {
            data.name = cleanName(patch.name);
            await assertName(this.prisma, {
                name: data.name, kind: THING, userId: actorId,
                stored: async () => (await this.prisma.groupChat.findUnique({ where: { id: groupId }, select: { name: true } }))?.name,
            });
        }
        if (patch.description !== undefined) {
            data.description = patch.description ? String(patch.description).slice(0, 280) : null;
        }
        if (patch.avatarUrl !== undefined) {
            const now = patch.avatarUrl && await this.prisma.groupChat.findUnique({ where: { id: groupId }, select: { avatarUrl: true } });
            data.avatarUrl = cleanPicture(patch.avatarUrl, now?.avatarUrl);
        }

        const group = await this.prisma.groupChat.update({ where: { id: groupId }, data });
        if (data.name !== undefined) {
            await this._systemMessage(groupId, 'Group renamed', { kind: 'GROUP_RENAMED', actorId, name: data.name });
        }
        if (data.avatarUrl !== undefined) {
            await this._systemMessage(groupId, 'Group picture changed', { kind: 'GROUP_PICTURE_CHANGED', actorId });
        }
        await this._tellMembersChanged(groupId);
        return group;
    }

    // =========================================================================
    // MEMBERSHIP
    // =========================================================================

    async addMember(actorId, groupId, { userId, phone, role, vouchPayload }) {
        // Validate actor is admin
        await this._assertAdmin(actorId, groupId);
        const newRole = role || 'MEMBER';
        this._assertRole(newRole);
        const group = await this.prisma.groupChat.findUnique({
            where: { id: groupId },
            include: { susuGroup: true, members: true },
        });
        if (!group) throw new GroupError(CODES.GROUP_NOT_FOUND, 'Group not found', 404);

        const isSusu = !!group.susuGroupId;

        // For Susu-enabled groups, require a vouch payload from inviter +
        // queue a second-voucher request via VouchRecord(status=PENDING).
        if (isSusu) {
            if (!vouchPayload || !vouchPayload.relationship || !vouchPayload.reasonForTrust) {
                throw new Error('Susu groups require a vouch form from the inviter');
            }
            if (!vouchPayload.acknowledgesPenalty) {
                throw new Error('Inviter must acknowledge the voucher-penalty clause');
            }
        }

        const inviteeId = await this._findInvitee({ userId, phone });
        // A Susu keeps the vouch for a number that has no account yet. A plain
        // group has nobody to add, and must not say that it added someone.
        if (!inviteeId && !(isSusu && phone)) {
            if (!phone) throw invalid('Choose someone to add.');
            throw new GroupError(CODES.MEMBER_NOT_FOUND, 'Nobody on Azaman can be found with that number.', 404);
        }
        const current = (group.members || []).filter((m) => !m.removedAt);
        if (inviteeId && current.some((m) => m.userId === inviteeId)) {
            throw new GroupError(CODES.ALREADY_A_MEMBER, 'They are already in this group.', 409);
        }
        if (inviteeId) {
            await assertCanContact(this.prisma, actorId, inviteeId);
            await assertMayAddToGroup(this.prisma, actorId, [inviteeId]);
        }
        if (inviteeId && current.length >= MAX_GROUP_MEMBERS) throw groupFull();

        // If invitee is already on the platform, add as PENDING_VOUCH
        // (or PENDING_CONTRACT for casual groups, since no contract).
        let memberRow = null;
        if (inviteeId) {
            memberRow = await this._locked(groupId, async (tx) => {
                if (newRole === 'ADMIN') await this._assertAdminSeat(tx, groupId);
                return tx.groupMember.upsert({
                    where: { groupId_userId: { groupId, userId: inviteeId } },
                    update: { removedAt: null, removedReason: null, role: newRole, joinedAt: new Date() },
                    create: { groupId, userId: inviteeId, role: newRole },
                });
            });
        }

        // Write the inviter vouch row
        if (isSusu) {
            await this.prisma.vouchRecord.create({
                data: {
                    groupId,
                    inviteeId,
                    inviteePhone: inviteeId ? null : phone,
                    voucherId: actorId,
                    isInviter: true,
                    relationship: String(vouchPayload.relationship).slice(0, 80),
                    durationKnown: String(vouchPayload.durationKnown || 'unspecified').slice(0, 40),
                    reasonForTrust: String(vouchPayload.reasonForTrust).slice(0, 500),
                    acknowledgesPenalty: !!vouchPayload.acknowledgesPenalty,
                    status: 'COMPLETED',
                    submittedAt: new Date(),
                },
            });
        }

        // The whole group reads this row: it names nobody's phone number.
        if (inviteeId) {
            await this._systemMessage(groupId, 'Member added', {
                kind: 'MEMBER_ADDED', actorId, inviteeId, targetUserId: inviteeId, isInviter: true,
            });
            this._notifyAdded(inviteeId, group, actorId);
            await this._tellMembersChanged(groupId);
        }

        return memberRow;
    }

    async removeMember(actorId, groupId, targetUserId, reason) {
        if (actorId === targetUserId) return this.leaveGroup(actorId, groupId);
        await this._assertAdmin(actorId, groupId);
        const member = await this._activeMember(groupId, targetUserId);
        if (!member) throw noSuchMember();
        const group = await this.prisma.groupChat.findUnique({
            where: { id: groupId }, select: { createdById: true, susuGroupId: true },
        });
        if (group?.createdById === targetUserId && member.role === 'ADMIN') {
            throw new GroupError(CODES.GROUP_CREATOR, 'The person who made the group cannot be removed.', 409);
        }
        await this._assertNoRunningSusu(group, targetUserId,
            'They are in this group\'s Susu. It has to finish or be cancelled before they can be removed.');

        await this.prisma.groupMember.update({
            where: { id: member.id },
            data: { removedAt: new Date(), removedReason: typeof reason === 'string' && reason ? reason.slice(0, 280) : 'admin removed' },
        });
        evictFromGroupRoom(this.io, groupId, targetUserId);

        await this._systemMessage(groupId, 'Member removed', { kind: 'MEMBER_REMOVED', actorId, targetUserId });
        this._tellChanged(groupId, [targetUserId], false);
        await this._tellMembersChanged(groupId);
    }

    /**
     * Leave a group. When the last admin leaves, the person who made the group
     * takes over if they are still in it, else whoever has been in it longest,
     * so a group with people in it always has an admin.
     */
    async leaveGroup(userId, groupId) {
        if (!(await this._activeMember(groupId, userId))) throw notMember();
        const group = await this.prisma.groupChat.findUnique({
            where: { id: groupId }, select: { name: true, createdById: true, susuGroupId: true },
        });
        await this._assertNoRunningSusu(group, userId,
            'You are in this group\'s Susu. It has to finish or be cancelled before you can leave.');

        const heir = await this._locked(groupId, async (tx) => {
            const { count } = await tx.groupMember.updateMany({
                where: { groupId, userId, removedAt: null },
                data: { removedAt: new Date(), removedReason: 'left', role: 'MEMBER' },
            });
            if (count === 0) throw notMember();
            const left = await tx.groupMember.findMany({
                where: { groupId, ...ACTIVE },
                orderBy: [{ joinedAt: 'asc' }, { id: 'asc' }],
                select: { id: true, userId: true, role: true },
            });
            if (left.length === 0 || left.some((m) => m.role === 'ADMIN')) return null;
            const next = left.find((m) => m.userId === group?.createdById) || left[0];
            await tx.groupMember.update({ where: { id: next.id }, data: { role: 'ADMIN' } });
            return next.userId;
        });
        evictFromGroupRoom(this.io, groupId, userId);

        await this._systemMessage(groupId, 'Member left', { kind: 'MEMBER_LEFT', targetUserId: userId });
        if (heir) {
            await this._systemMessage(groupId, 'New group admin', { kind: 'ADMIN_ADDED', targetUserId: heir });
            this._notify(heir, 'You are now a group admin', `You are now an admin of "${group.name}"`, groupId);
        }
        this._tellChanged(groupId, [userId], false);
        await this._tellMembersChanged(groupId);
    }

    async setRole(actorId, groupId, targetUserId, role) {
        await this._assertAdmin(actorId, groupId);
        this._assertRole(role);

        const { member, changed } = await this._locked(groupId, async (tx) => {
            const target = await tx.groupMember.findUnique({
                where: { groupId_userId: { groupId, userId: targetUserId } },
            });
            if (!target || target.removedAt) throw noSuchMember();
            if (target.role === role) return { member: target, changed: false };
            if (role === 'ADMIN') await this._assertAdminSeat(tx, groupId);
            else {
                const group = await tx.groupChat.findUnique({ where: { id: groupId }, select: { createdById: true } });
                if (group?.createdById === targetUserId && actorId !== targetUserId) {
                    throw new GroupError(CODES.GROUP_CREATOR, 'The person who made the group stays an admin.', 409);
                }
                if (await this._adminCount(tx, groupId) <= 1) {
                    throw new GroupError(CODES.LAST_ADMIN, 'Make someone else an admin first.', 409);
                }
            }
            return {
                member: await tx.groupMember.update({
                    where: { groupId_userId: { groupId, userId: targetUserId } },
                    data: { role },
                }),
                changed: true,
            };
        });
        if (changed) await this._tellMembersChanged(groupId);
        return member;
    }

    // =========================================================================
    // MESSAGES
    // =========================================================================

    // An ordinary message a member writes. System and Susu cards are written by
    // the server (_systemMessage and the Susu services), never through here.
    // Sending a localId again returns the first message and tells nobody.
    async sendMessage({ groupId, senderId, localId = null, type, content, media, replyToId, replyToText, replyToSenderName, stickerAssetPath, stickerIsAnimated }) {
        // Validate sender is an active member
        const member = await this.prisma.groupMember.findUnique({
            where: { groupId_userId: { groupId, userId: senderId } },
        });
        if (!member || member.removedAt) throw notMember();

        const checked = checkOrdinaryMessage({ type, content, mediaUrl: media?.url, stickerAssetPath });
        if (!checked.ok) throw Object.assign(new Error(checked.message), { refusalCode: checked.code });

        const once = {
            scope: { groupId, senderId }, localId,
            include: { sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } } },
        };
        const sent = await findSent(this.prisma.groupMessage, once);
        if (sent) {
            await addTeamBadges(this.prisma, [sent.sender]);
            return visibleMessage(sent);
        }

        const data = {
            type: checked.type,
            content: content ?? null,
        };
        if (media) {
            data.mediaUrl = media.url;
            data.mediaType = media.type;
            data.mediaMimeType = media.mimeType;
            data.mediaSize = media.size;
            data.mediaDuration = media.duration;
            data.mediaWaveformPeaks = media.waveformPeaks;
            data.linkPreview = await previewFor(this.prisma, {
                type: checked.type, content, mediaUrl: media.url, linkPreview: media.linkPreview,
            }) ?? undefined;
            const dims = readMediaDimensions(media.width, media.height);
            if (dims) data.metadata = withMediaDimensions(null, dims);
        }
        // B-5: reply-to support
        if (replyToId) {
            data.replyToId = replyToId;
            data.replyToText = replyToText || null;
            data.replyToSenderName = replyToSenderName || null;
        }
        // B-5: sticker support
        if (stickerAssetPath) {
            data.stickerAssetPath = stickerAssetPath;
            data.stickerIsAnimated = stickerIsAnimated === true ? true : null;
        }

        const bindings = await bindMentions(this.prisma, groupId, content);
        if (bindings.mentionsV1) data.metadata = { ...data.metadata, ...bindings };
        Object.assign(data, await groupExpiry(this.prisma, groupId));

        const { message: msg, repeated } = await createOnce(this.prisma.groupMessage, { ...once, data });
        await addTeamBadges(this.prisma, [msg.sender]);
        if (repeated) return visibleMessage(msg);

        // Update group updatedAt for ordering
        await this.prisma.groupChat.update({
            where: { id: groupId },
            data: { updatedAt: new Date() },
        });

        // Live delivery, under the event the app listens for. The sender is left
        // out: they have the message in this response, and with no client id on
        // the REST body the app could not match an echo to its own bubble and
        // would show the message twice.
        if (this.io) {
            this.io.to(`group_${groupId}`).except(`user_${senderId}`).emit('new_group_message', msg);
        }
        // Not awaited: the answer waits for neither the lists nor the push service.
        announceGroupActivity({ prisma: this.prisma, io: this.io, groupId, message: msg });
        pushGroupMessage({ prisma: this.prisma, io: this.io, message: msg });

        return msg;
    }

    async listMessages({ groupId, userId, cursor, limit = 30 }) {
        // Confirm member access
        const member = await this.prisma.groupMember.findUnique({
            where: { groupId_userId: { groupId, userId } },
        });
        if (!member || member.removedAt) throw notMember();

        const take = Math.min(Math.max(limit, 1), 100);
        const messages = await this.prisma.groupMessage.findMany({
            where: { groupId },
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            take,
            orderBy: { createdAt: 'desc' },
            include: {
                sender: { select: { id: true, username: true, displayName: true, profilePictureUrl: true } },
            },
        });
        await addTeamBadges(this.prisma, messages.map((m) => m.sender));
        const own = await withOwnStars(this.prisma, 'group', userId, messages);
        return {
            disappearAfterSeconds: await timerOfGroup(this.prisma, groupId),
            messages: await withCurrentQuotes(this.prisma.groupMessage, { groupId }, own.map(visibleMessage)),
            nextCursor: messages.length === take ? messages[messages.length - 1].id : null,
        };
    }

    // =========================================================================
    // INTERNAL
    // =========================================================================

    async _assertAdmin(actorId, groupId) {
        const member = await this.prisma.groupMember.findUnique({
            where: { groupId_userId: { groupId, userId: actorId } },
        });
        if (!member || member.removedAt) throw notMember();
        if (member.role !== 'ADMIN') throw new GroupError(CODES.ADMIN_ONLY, 'Admin only', 403);
    }

    _assertRole(role) {
        if (role !== 'ADMIN' && role !== 'MEMBER') throw invalid('role must be ADMIN or MEMBER');
    }

    _adminCount(client, groupId) {
        return client.groupMember.count({ where: { groupId, role: 'ADMIN', ...ACTIVE } });
    }

    async _assertAdminSeat(client, groupId) {
        if (await this._adminCount(client, groupId) >= MAX_GROUP_ADMINS) throw tooManyAdmins();
    }

    async _activeMember(groupId, userId) {
        const member = await this.prisma.groupMember.findUnique({
            where: { groupId_userId: { groupId, userId } },
        });
        return member && !member.removedAt ? member : null;
    }

    // Changes to who runs a group go one at a time: two admins leaving
    // together must not leave it with none.
    _locked(groupId, work) {
        return this.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "GroupChat" WHERE "id" = ${groupId} FOR UPDATE`;
            return work(tx);
        });
    }

    /** The account to add: by id, or by a verified number its owner lets people find. */
    async _findInvitee({ userId, phone }) {
        if (userId) {
            const [id] = cleanIds([userId]);
            const person = await this.prisma.user.findUnique({ where: { id }, select: { id: true, isDeleted: true } });
            if (!person || person.isDeleted) throw noSuchPerson();
            return person.id;
        }
        const number = normalizeE164(phone);
        if (!number) {
            if (phone) throw invalid('Check the phone number.');
            return null;
        }
        const person = await this.prisma.user.findFirst({
            where: {
                phoneVerified: true, discoverable: true, isDeleted: false,
                OR: [{ phoneNumber: number }, { phoneHash: hashPhone(number) }],
            },
            select: { id: true },
        });
        return person ? person.id : null;
    }

    // Someone taking part in a Susu that is being set up or has money in it
    // stays in its group until it is over.
    async _assertNoRunningSusu(group, userId, message) {
        if (!group?.susuGroupId) return;
        const seat = await this.prisma.susuMember.findFirst({
            where: {
                susuGroupId: group.susuGroupId, userId, status: { not: 'REMOVED' },
                susu: { status: { in: ['CONFIGURING', 'ACTIVE', 'FROZEN_DISPUTE'] } },
            },
            select: { id: true },
        });
        if (seat) throw new GroupError(CODES.SUSU_RUNNING, message, 409);
    }

    // Never awaited and never throws: the change is already stored.
    _notify(userId, title, body, groupId, actorId = null) {
        if (!this.notificationService) return;
        Promise.resolve()
            .then(() => this.notificationService.sendNotification({
                userId, title, body, category: 'GENERAL', actorId,
                actionPayload: { action: 'OPEN_GROUP', groupId },
            }))
            .catch((err) => logger.error({ err }, '[groupChat] notification failed (non-fatal)'));
    }

    _notifyAdded(userId, group, actorId) {
        this._notify(userId, 'Added to a Group', `You were added to "${group.name}"`, group.id, actorId);
    }

    /**
     * group_changed { groupId, member }: the name, picture, people or admins of
     * a group changed, or (member: false) this person is no longer in it. Sent
     * to people's own rooms, so it reaches them on any screen.
     */
    _tellChanged(groupId, userIds, member = true) {
        if (!this.io || userIds.length === 0) return;
        this.io.to(userIds.map((id) => `user_${id}`)).emit('group_changed', { groupId, member });
    }

    async _tellMembersChanged(groupId) {
        try {
            const members = await this.prisma.groupMember.findMany({
                where: { groupId, removedAt: null }, select: { userId: true },
            });
            this._tellChanged(groupId, members.map((m) => m.userId));
        } catch (err) {
            logger.error({ err, groupId }, '[groupChat] live update failed (non-fatal)');
        }
    }

    async _systemMessage(groupId, content, metadata = {}) {
        const msg = await this.prisma.groupMessage.create({
            data: {
                groupId,
                senderId: null,
                type: 'SYSTEM',
                content,
                metadata,
            },
        });
        if (this.io) this.io.to(`group_${groupId}`).emit('new_group_message', msg);
        return msg;
    }
}

module.exports = { GroupChatService, MAX_GROUP_MEMBERS };
