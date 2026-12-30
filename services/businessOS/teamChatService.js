// services/businessOS/teamChatService.js
// =============================================================================
// Private one-to-one messages between two people who work at one business.
//
// These live in their own table (BusinessTeamMessage). BusinessConversation is
// not used: its threads are a shared inbox that other staff can open.
//
// The rules, checked again on every read and every write:
//   - the caller is the business owner or an ACTIVE employee of it;
//   - so is the other person;
//   - someone limited to some outlets reaches only the owner, whole-business
//     staff, and staff who share an outlet with them (the limits come from the
//     same rights reader as the permission middleware).
//   - messages are read and written on duty only: staff must be clocked in at
//     THIS business (a shift open somewhere else does not count). The owner is
//     never clocked in, so they may always use it as the owner. The other person
//     may be off duty: the message waits for them, and nothing is pushed to them.
// The list of people stays open off duty, so a colleague can still be found.
// A person the caller may not reach is answered exactly like one who does not
// exist. Only the two people in a conversation can read it: every query is
// keyed by the caller's own user id. There is no owner, manager or admin view.
//
// Clients see employee ids (or 'owner') and the same public identity a friend
// lookup shows (services/identity), never user ids. Nothing here is written to
// personal chat (DirectMessage, Conversation). Messages are stored by
// user id, so if a business changes hands the new owner does not inherit the
// previous owner's conversations.
//
// Unread counts are the caller's own and are given on duty only: off duty they
// are null (not known), never 0. Reading a conversation marks nothing; the
// client names the newest incoming message it has shown (markRead). The sender
// is never told that a message was read.
// =============================================================================
'use strict';

const { employeeRights } = require('../access/effectiveRights');

const OWNER_ID = 'owner';
const PAGE = 50;
const MAX_CONVERSATIONS = 50;
const MAX_TEXT = 1000;
const MAX_REQUEST_ID = 100;
const MAX_MESSAGE_ID = 64;

const USER_SELECT = { select: { username: true, displayName: true, azamanId: true, profilePictureUrl: true, isDeleted: true } };
const EMPLOYEE_SELECT = {
    id: true, userId: true, businessProfileId: true, role: true, title: true, permissions: true,
    user: USER_SELECT,
    roleAssignments: { include: { role: true } },
};
const MESSAGE_SELECT = { id: true, text: true, senderId: true, createdAt: true };

class TeamChatError extends Error {
    constructor(httpStatus, code, message) {
        super(message);
        this.httpStatus = httpStatus;
        this.code = code;
    }
}

const notAllowed = () => new TeamChatError(403, 'BUSINESS_NOT_ALLOWED', 'You do not work at this business.');
const noMember = () => new TeamChatError(404, 'TEAM_MEMBER_NOT_FOUND', 'That team member is not available.');

const offDuty = () => new TeamChatError(403, 'NOT_ON_DUTY', 'Clock in at this business to use team chat.');

// Clocked in now. A shift can be LATE only by clocking in, but the time is asked for too.
const OPEN_SHIFT = { status: { in: ['CLOCKED_IN', 'LATE'] }, clockInTime: { not: null }, clockOutTime: null };

// The picture address is text the person can set themselves.
function safeAvatarUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
    } catch {
        return null;
    }
}

const ownerPerson = (business) => ({
    id: OWNER_ID, userId: business.userId, user: business.user, label: 'Owner', outletIds: null,
});

function employeePerson(row, now) {
    return {
        id: row.id,
        userId: row.userId,
        user: row.user,
        label: (row.title && row.title.trim()) || row.role.charAt(0) + row.role.slice(1).toLowerCase(),
        outletIds: employeeRights(row, now).outletIds, // null = every outlet
    };
}

const isLive = (person) => Boolean(person.user) && !person.user.isDeleted;

function canReach(a, b) {
    if (a.userId === b.userId) return false;
    if (a.outletIds === null || b.outletIds === null) return true;
    return a.outletIds.some((id) => b.outletIds.includes(id));
}

const messageView = (row, userId) => ({
    id: row.id,
    text: row.text,
    mine: row.senderId === userId,
    createdAt: new Date(row.createdAt).toISOString(),
});

class TeamChatService {
    constructor(prisma, { now = () => new Date() } = {}) {
        this.prisma = prisma;
        this.now = now;
    }

    // The business and the caller's own place in it, from their durable records.
    async _caller(businessProfileId, userId) {
        const business = await this.prisma.businessProfile.findUnique({
            where: { id: businessProfileId },
            select: { id: true, userId: true, user: USER_SELECT },
        });
        if (!business) throw notAllowed();
        let me;
        if (business.userId === userId) {
            me = ownerPerson(business);
        } else {
            const row = await this.prisma.businessEmployee.findFirst({
                where: { businessProfileId, userId, status: 'ACTIVE' },
                select: EMPLOYEE_SELECT,
            });
            if (!row) throw notAllowed();
            me = employeePerson(row, this.now());
        }
        if (!isLive(me)) throw notAllowed();
        return { business, me };
    }

    // Both people of a conversation, or a refusal.
    async _pair(businessProfileId, userId, memberId) {
        const { business, me } = await this._caller(businessProfileId, userId);
        if (me.id !== OWNER_ID) {
            const open = await this.prisma.shift.findMany({
                where: { businessProfileId, userId, ...OPEN_SHIFT }, select: { userId: true }, take: 1,
            });
            if (!open.length) throw offDuty();
        }
        let other = null;
        if (memberId === OWNER_ID) {
            other = ownerPerson(business);
        } else {
            const row = await this.prisma.businessEmployee.findFirst({
                where: { id: memberId, businessProfileId, status: 'ACTIVE' },
                select: EMPLOYEE_SELECT,
            });
            // An owner with their own employee row is reached as 'owner' only.
            if (row && row.userId !== business.userId) other = employeePerson(row, this.now());
        }
        if (!other || !isLive(other) || !canReach(me, other)) throw noMember();
        return { me, other };
    }

    // Shared access rules for the team list, conversations and the badge.
    async _reachable(businessProfileId, userId) {
        const { business, me } = await this._caller(businessProfileId, userId);
        const rows = await this.prisma.businessEmployee.findMany({
            where: { businessProfileId, status: 'ACTIVE', userId: { notIn: [userId, business.userId] } },
            select: EMPLOYEE_SELECT,
        });
        const now = this.now();
        const people = [ownerPerson(business), ...rows.map((r) => employeePerson(r, now))]
            .filter((p) => isLive(p) && canReach(me, p));
        return { me, people };
    }

    // The badge needs one count, without reading the last message times,
    // building colleague cards or retrieving the shifts of every colleague.
    async _unreadAt(businessProfileId, userId) {
        const { me, people } = await this._reachable(businessProfileId, userId);
        const ids = people.map((p) => p.userId);
        const [duty, unreadCount] = await Promise.all([
            me.id === OWNER_ID ? null : this.prisma.shift.findMany({
                where: { businessProfileId, userId, ...OPEN_SHIFT },
                select: { userId: true }, take: 1,
            }),
            ids.length ? this.prisma.businessTeamMessage.count({
                where: { businessProfileId, recipientId: userId, senderId: { in: ids }, readAt: null },
            }) : 0,
        ]);
        return { canChat: me.id === OWNER_ID || duty.length > 0, unreadCount };
    }

    async _roster(businessProfileId, userId) {
        const { me, people } = await this._reachable(businessProfileId, userId);
        const ids = people.map((p) => p.userId);
        const [shifts, sent, received, waiting] = await Promise.all([
            this.prisma.shift.findMany({
                where: { businessProfileId, userId: { in: [userId, ...ids] }, ...OPEN_SHIFT },
                select: { userId: true },
            }),
            this.prisma.businessTeamMessage.groupBy({
                by: ['recipientId'],
                where: { businessProfileId, senderId: userId, recipientId: { in: ids } },
                _max: { createdAt: true },
            }),
            this.prisma.businessTeamMessage.groupBy({
                by: ['senderId'],
                where: { businessProfileId, recipientId: userId, senderId: { in: ids } },
                _max: { createdAt: true },
            }),
            this.prisma.businessTeamMessage.groupBy({
                by: ['senderId'],
                where: { businessProfileId, recipientId: userId, senderId: { in: ids }, readAt: null },
                _count: { _all: true },
            }),
        ]);
        const onDuty = new Set(shifts.map((s) => s.userId));
        const canChat = me.id === OWNER_ID || onDuty.has(userId);
        const unread = new Map(waiting.map((g) => [g.senderId, g._count._all]));
        const last = new Map();
        const note = (id, at) => {
            if (at && (!last.has(id) || at > last.get(id))) last.set(id, at);
        };
        sent.forEach((g) => note(g.recipientId, g._max.createdAt));
        received.forEach((g) => note(g.senderId, g._max.createdAt));

        const entries = people.map((p) => ({
            userId: p.userId,
            lastAt: last.get(p.userId) || null,
            view: {
                id: p.id,
                name: p.user.displayName || p.user.username,
                username: p.user.username,
                azamanId: p.user.azamanId || null,
                avatarUrl: safeAvatarUrl(p.user.profilePictureUrl),
                role: p.label,
                onDuty: onDuty.has(p.userId),
                lastMessageAt: last.has(p.userId) ? new Date(last.get(p.userId)).toISOString() : null,
                unreadCount: canChat ? unread.get(p.userId) || 0 : null,
            },
        }));
        return { canChat, entries };
    }

    async listMembers({ businessProfileId, userId }) {
        const { canChat, entries } = await this._roster(businessProfileId, userId);
        const members = entries.map((e) => e.view)
            // Latest conversation first, then people not yet written to, by name.
            .sort((a, b) => (b.lastMessageAt || '').localeCompare(a.lastMessageAt || '') || a.name.localeCompare(b.name));
        return { canChat, members };
    }

    // Every business the caller owns or is clocked in at, with the people they may reach there.
    async _openPlaces(userId, load = this._roster) {
        const [owned, jobs, shifts] = await Promise.all([
            this.prisma.businessProfile.findMany({ where: { userId }, select: { id: true, businessName: true } }),
            this.prisma.businessEmployee.findMany({
                where: { userId, status: 'ACTIVE' },
                select: { businessProfile: { select: { id: true, businessName: true } } },
            }),
            this.prisma.shift.findMany({ where: { userId, ...OPEN_SHIFT }, select: { businessProfileId: true } }),
        ]);
        const onDutyAt = new Set(shifts.map((s) => s.businessProfileId));
        const places = new Map(owned.map((b) => [b.id, b]));
        for (const { businessProfile: b } of jobs) if (onDutyAt.has(b.id)) places.set(b.id, b);

        const open = await Promise.all([...places.values()].map(async (business) => {
            try {
                const result = await load.call(this, business.id, userId);
                return result.canChat ? { business, ...result } : null; // null: clocked out since
            } catch (err) {
                if (err instanceof TeamChatError) return null; // the job ended since it was listed
                throw err;
            }
        }));
        return open.filter(Boolean);
    }

    // How many messages wait for the caller: numbers only, nobody's name or words.
    async unreadCounts({ userId }) {
        const businesses = (await this._openPlaces(userId, this._unreadAt)).map(({ business, unreadCount }) => ({
            businessId: business.id, unreadCount,
        }));
        const canChat = businesses.length > 0;
        return { canChat, unreadCount: canChat ? businesses.reduce((sum, b) => sum + b.unreadCount, 0) : null, businesses };
    }

    // The caller's conversations at every business they own or are clocked in at.
    async listInbox({ userId }) {
        const open = await this._openPlaces(userId);
        const canChat = open.length > 0;
        const found = open.flatMap(({ business, entries }) => entries.filter((e) => e.lastAt).map((e) => ({ ...e, business })));
        found.sort((a, b) => b.lastAt - a.lastAt);
        const shown = found.slice(0, MAX_CONVERSATIONS);
        if (!shown.length) return { canChat, conversations: [] };

        // Each conversation's newest message, by the exact time already found.
        const rows = await this.prisma.businessTeamMessage.findMany({
            where: {
                OR: shown.flatMap((c) => [[userId, c.userId], [c.userId, userId]].map(([senderId, recipientId]) => ({
                    businessProfileId: c.business.id, senderId, recipientId, createdAt: c.lastAt,
                }))),
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: { ...MESSAGE_SELECT, recipientId: true, businessProfileId: true },
        });
        const conversations = shown.flatMap((c) => {
            const row = rows.find((r) => r.businessProfileId === c.business.id
                && (r.senderId === c.userId || r.recipientId === c.userId));
            const { unreadCount, ...member } = c.view;
            return row ? [{
                businessId: c.business.id, businessName: c.business.businessName, member, lastMessage: messageView(row, userId), unreadCount,
            }] : [];
        });
        return { canChat, conversations };
    }

    async listMessages({ businessProfileId, userId, memberId }) {
        const { me, other } = await this._pair(businessProfileId, userId, memberId);
        const rows = await this.prisma.businessTeamMessage.findMany({
            where: {
                businessProfileId,
                OR: [
                    { senderId: me.userId, recipientId: other.userId },
                    { senderId: other.userId, recipientId: me.userId },
                ],
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: PAGE,
            select: MESSAGE_SELECT,
        });
        return rows.reverse().map((r) => messageView(r, userId));
    }

    // Marks the named incoming message and those before it as read by the caller.
    async markRead({ businessProfileId, userId, memberId, messageId }) {
        if (typeof messageId !== 'string' || !messageId || messageId.length > MAX_MESSAGE_ID || messageId.includes('\0')) {
            throw new TeamChatError(400, 'INVALID_MESSAGE_ID', 'Name the newest message that was read.');
        }
        const { me, other } = await this._pair(businessProfileId, userId, memberId);
        const incoming = { businessProfileId, senderId: other.userId, recipientId: me.userId };
        const upTo = await this.prisma.businessTeamMessage.findFirst({
            where: { id: messageId, ...incoming }, select: { id: true, createdAt: true },
        });
        if (!upTo) throw new TeamChatError(404, 'TEAM_MESSAGE_NOT_FOUND', 'That message is not in this conversation.');
        // The same order the conversation is shown in: by time, then by id.
        await this.prisma.businessTeamMessage.updateMany({
            where: {
                ...incoming,
                readAt: null,
                OR: [{ createdAt: { lt: upTo.createdAt } }, { createdAt: upTo.createdAt, id: { lte: upTo.id } }],
            },
            data: { readAt: this.now() },
        });
        return { unreadCount: await this.prisma.businessTeamMessage.count({ where: { ...incoming, readAt: null } }) };
    }

    async sendMessage({ businessProfileId, userId, memberId, text, requestId }) {
        const body = typeof text === 'string' ? text.trim() : '';
        // PostgreSQL text cannot hold a NUL character.
        if (!body || body.length > MAX_TEXT || body.includes('\0')) {
            throw new TeamChatError(400, 'INVALID_TEXT', `Write a message of 1 to ${MAX_TEXT} characters.`);
        }
        const key = typeof requestId === 'string' ? requestId.trim() : '';
        if (!key || key.length > MAX_REQUEST_ID || key.includes('\0')) {
            throw new TeamChatError(400, 'INVALID_REQUEST_ID', `requestId must be 1 to ${MAX_REQUEST_ID} characters.`);
        }
        const { me, other } = await this._pair(businessProfileId, userId, memberId);

        const earlier = () => this.prisma.businessTeamMessage.findUnique({
            where: { senderId_requestId: { senderId: me.userId, requestId: key } },
            select: { ...MESSAGE_SELECT, businessProfileId: true, recipientId: true },
        });
        let row = await earlier();
        if (!row) {
            try {
                const created = await this.prisma.businessTeamMessage.create({
                    data: { businessProfileId, senderId: me.userId, recipientId: other.userId, requestId: key, text: body },
                    select: MESSAGE_SELECT,
                });
                return messageView(created, userId);
            } catch (err) {
                if (!err || err.code !== 'P2002') throw err;
                row = await earlier(); // the same request arrived twice at once
                if (!row) throw err;
            }
        }
        if (row.businessProfileId !== businessProfileId || row.recipientId !== other.userId || row.text !== body) {
            throw new TeamChatError(409, 'REQUEST_ID_REUSED', 'This requestId was already used for a different message. Nothing was sent.');
        }
        return messageView(row, userId);
    }
}

module.exports = { TeamChatService, TeamChatError, OWNER_ID };
