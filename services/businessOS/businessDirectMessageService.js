// services/businessOS/businessDirectMessageService.js
// =============================================================================
// r35/P0-P1 — canonical authority for the legacy /api/direct-messages surface.
//
// The legacy routes (GET /business-inbox, GET /thread, POST /send) trusted
// caller-supplied businessId/userId, which let ANY authenticated user:
//   • enumerate a business's private customer conversations;
//   • read a conversation belonging to another business;
//   • create a conversation under another business while impersonating its
//     staff (the authenticated caller was recorded as participantA).
//
// This service is the single authority the legacy routes now delegate to,
// with the same semantics the Business OS messaging surface already
// enforces (server-derived business context + participant proof):
//   • business-side authority = the caller's SERVER-RESOLVED context (owner
//     of, or ACTIVE employee of, that exact business). A caller-supplied
//     businessId is advisory at most and can never elevate access;
//   • customer-side authority = proof that the caller PARTICIPATES in the
//     exact BusinessConversation being read or written;
//   • only business-side authority may CREATE a BusinessConversation — the
//     durable businessProfileId stays attached to a real staff identity;
//   • concurrent duplicate conversation creation is serialized per business
//     (row lock on the BusinessProfile) and converges on one conversation;
//   • message insert + conversation preview update commit in ONE transaction.
// =============================================================================

'use strict';

const { isTillOrder } = require('../../src/lib/tillOrder');
const { chatPreview } = require('../../utils/chatPreview');
const { Prisma } = require('@prisma/client');
const { resolveBusinessContext, resolvePermissions } = require('../../middleware/requirePermission');
const { PROFILE_SELECT, resolveExperience } = require('../marketplace/merchantExperience');
const { onShelfWhere } = require('../shopShelvesService');
const storeChatNotices = require('../storeChatNotices');
const { whoCanAnswer } = require('../tellBusiness');
const { createOnce, readLocalId, LOCAL_ID_REFUSAL } = require('../chat/sendOnce');
const { assertCanContact, hiddenUserIds, CannotContactError } = require('../userBlockService');
const logger = require('../../src/config/logger');

// Customer chats are private. The owner and full-access admins read them;
// an employee needs this right (every active employee could read every chat).
const carts = require('../cartOffers');
const completedCartPurchases = require('../completedCartPurchases');
const MESSAGES_RIGHT = 'customers.messages';

const fail = (status, code, message) => {
    const err = new Error(message);
    err.status = status;
    err.code = code;
    return err;
};

// Strict positive integer parse — 'abc', 'NaN', '12.5', '-1' all fail closed.
const parseUserId = (value, field = 'userId') => {
    const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
    if (!Number.isInteger(n) || n < 1) throw fail(400, 'INVALID_INPUT', `${field} must be a valid user id.`);
    return n;
};

// The newest chats and messages one answer brings; older ones are asked for.
const INBOX_MAX = 200;
const PAGE_MAX = 100;
const STAFF_NAME = { id: true, username: true, displayName: true };
const nameOf = (person) => person?.displayName?.trim() || person?.username || null;

const requireId = (value, field) => {
    if (typeof value !== 'string' || !value.trim()) throw fail(400, 'INVALID_INPUT', `${field} required`);
    return value.trim();
};

// A product name can be 200 characters, the length of the inbox preview.
// Shortened so the start of the question still shows there.
const PRODUCT_LABEL_MAX = 80;

// A place name is typed by the operator; two of them must leave room for the
// question in the inbox preview.
const PLACE_LABEL_MAX = 40;
const shorten = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const CLOSED_TRIP_STATUSES = ['CANCELLED', 'DEPARTED', 'ARRIVED', 'COMPLETED'];
/** "24 Dec, 14:30": Ghana keeps GMT all year. */
const departureLabel = (at) => `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}, ${at.toISOString().slice(11, 16)}`;

// What the customer app receives: no user ids.
const customerMessage = ({ id, text, senderType, createdAt }) => ({ id, text, senderType, createdAt });

// A block between a passenger and a coach operator (its owner, or the member
// of staff writing) ends their chat in both directions, also a thread opened
// before it. Businesses that run no trips are not affected.
const assertRiderNotBlocked = async (prisma, { businessProfileId, riderId, staffId = null }) => {
    const hidden = await hiddenUserIds(prisma, riderId);
    if (hidden.size === 0) return;
    const trip = await prisma.transitTrip.findFirst({
        where: { businessProfileId }, select: { businessProfile: { select: { userId: true } } },
    });
    if (trip && (hidden.has(trip.businessProfile.userId) || hidden.has(staffId))) throw new CannotContactError();
};

class BusinessDirectMessageService {
    // app: with it, the other side's phone rings (services/storeChatNotices).
    constructor(prisma, io = null, app = null) {
        this.prisma = prisma;
        this.io = io;
        this.app = app;
    }

    // Server-derived staff context for the authenticated caller. This is the
    // ONLY source of business authority — never req.body/req.query.
    //
    // r39/P1 — ADMIN IMPERSONATION HANDOFF (the intended, explicit contract).
    // A genuine ADMIN may act on a business's support inbox, exactly as the
    // platform's other Business OS surfaces already allow. The authority is
    // the VALIDATED adminBusinessScope produced by the global
    // adminBusinessScope middleware ({ businessProfileId, business } — set
    // only for a JWT-verified ADMIN whose x-admin-business-id resolves to a
    // real BusinessProfile). The service consumes that validated object;
    // it NEVER re-trusts the raw header. Participant authority rules are
    // unchanged: an impersonated admin is business-side staff (via
    // resolveBusinessContext's isAdminImpersonation path), never a
    // customer participant.
    async _resolveStaffContext(user, advisoryBusinessId = null, adminScope = null) {
        const context = await resolveBusinessContext(this.prisma, user, {
            adminScoped: Boolean(adminScope),
            adminScopedBusinessId: adminScope?.businessProfileId ?? null,
            // Somebody with several businesses says which. It answers only when
            // they own it or work there.
            requestedBusinessId: adminScope ? null : advisoryBusinessId,
        });
        if (!context && advisoryBusinessId) throw fail(403, 'FORBIDDEN', 'Caller is not authorized for this business.');
        if (!context) return null;
        // An advisory businessId supplied by the caller must match the
        // server-derived context or it is a refusal, never a downgrade.
        if (advisoryBusinessId && advisoryBusinessId !== context.businessProfileId) {
            throw fail(403, 'FORBIDDEN', 'Caller is not authorized for this business.');
        }
        if (!(await this._mayReadCustomerChats(context, user))) {
            throw fail(403, 'MESSAGES_PERMISSION_REQUIRED', 'Reading customer messages needs the "Read and answer customer messages" permission. Ask the owner.');
        }
        return context;
    }

    // The owner, a scoped admin, or an employee holding customers.messages.
    async _mayReadCustomerChats(context, user) {
        if (context.isBusinessOwner || context.isAdminImpersonation) return true;
        const perms = await resolvePermissions(this.prisma, user.id, context.businessProfileId);
        return perms.includes('*') || perms.includes(MESSAGES_RIGHT);
    }

    // Is the caller a business-side actor (owner / active employee / scoped
    // ADMIN impersonation) of the exact businessProfileId?
    async _isStaffOf(user, businessProfileId, adminScope = null) {
        const context = await resolveBusinessContext(this.prisma, user, {
            adminScoped: Boolean(adminScope),
            adminScopedBusinessId: adminScope?.businessProfileId ?? null,
            requestedBusinessId: adminScope ? null : businessProfileId,
        });
        if (!context || context.businessProfileId !== businessProfileId) return false;
        // Staff of this business without the messages right are not
        // business-side for chats (they keep their own participant slots).
        return this._mayReadCustomerChats(context, user);
    }

    _conversationSummary(conv, viewerId, waiting) {
        // A colleague opening this inbox may be neither participant. A support
        // thread always addresses the customer in B, including when the owner
        // opened it on the shop's behalf. Legacy rows have no fixed ordering.
        const other = conv.channel === 'CUSTOMER_SUPPORT' || conv.participantAId === viewerId
            ? conv.participantB : conv.participantA;
        return {
            id: conv.conversationId,
            user: {
                id: other?.id,
                name: nameOf(other),
                // Legacy envelope field name, sourced from the real column.
                avatarUrl: other?.profilePictureUrl,
            },
            lastMessagePreview: conv.lastMessagePreview,
            lastMessageTime: conv.lastMessageAt,
            // What the customer wrote since anybody here last answered: one
            // answer from a colleague settles it for everybody.
            unreadCount: waiting.get(conv.conversationId) ?? 0,
        };
    }

    async _waiting(conversationIds) {
        if (!conversationIds.length) return new Map();
        const rows = await this.prisma.$queryRaw`
            SELECT bc."conversationId" AS id, COUNT(m."id")::int AS n
              FROM "BusinessConversation" bc
              JOIN "Message" m ON m."conversationId" = bc."conversationId" AND m."senderId" = bc."participantBId"
             WHERE bc."conversationId" IN (${Prisma.join(conversationIds)}) AND bc."channel" = 'CUSTOMER_SUPPORT'
               AND NOT EXISTS (
                     SELECT 1 FROM "Message" a
                      WHERE a."conversationId" = bc."conversationId" AND a."createdAt" >= m."createdAt"
                        AND a."senderId" IS DISTINCT FROM bc."participantBId")
             GROUP BY 1`;
        return new Map(rows.map((row) => [row.id, row.n]));
    }

    // For the business side: whatever the customer did not write, the shop did,
    // whoever answered. `by` names a colleague, never shown to the customer.
    _staffMessage(msg, viewerId, customerId) {
        const ours = msg.senderId !== customerId;
        return {
            id: msg.id, text: msg.content, createdAt: msg.createdAt, senderId: msg.senderId,
            senderType: ours ? 'business' : 'user',
            by: ours && msg.senderId !== viewerId ? nameOf(msg.sender) : null,
        };
    }

    _messageSummary(msg, viewerId, viewerIsStaff) {
        return {
            id: msg.id,
            text: msg.content,
            createdAt: msg.createdAt,
            senderId: msg.senderId,
            senderType: msg.senderId === viewerId ? (viewerIsStaff ? 'business' : 'user') : (viewerIsStaff ? 'user' : 'business'),
        };
    }

    // GET /business-inbox — the business the caller is STAFF of. Never the
    // caller's claim about which business they want to read.
    async businessInbox({ user, advisoryBusinessId, adminScope = null }) {
        const context = await this._resolveStaffContext(user, advisoryBusinessId ?? null, adminScope);
        if (!context) {
            throw fail(403, 'NO_BUSINESS_CONTEXT', 'No business context found for this account.');
        }
        const conversations = await this.prisma.businessConversation.findMany({
            where: {
                businessProfileId: context.businessProfileId,
                OR: [{ channel: 'CUSTOMER_SUPPORT' }, { channel: null }],
            },
            include: {
                // NOTE: User has profilePictureUrl — the legacy code selected a
                // nonexistent avatarUrl, which made the inbox 500 at runtime.
                participantA: { select: { ...STAFF_NAME, profilePictureUrl: true } },
                participantB: { select: { ...STAFF_NAME, profilePictureUrl: true } },
            },
            orderBy: { lastMessageAt: 'desc' },
            take: INBOX_MAX,
        });
        const waiting = await this._waiting(conversations.map((conv) => conv.conversationId));
        return {
            businessProfileId: context.businessProfileId,
            conversations: conversations.map((conv) => this._conversationSummary(conv, user.id, waiting)),
        };
    }

    // Locate the canonical BusinessConversation between a business and a
    // customer. r36/P0: CUSTOMER_SUPPORT threads (created by this service)
    // store the customer durably in participantB — the partial unique index
    // on (businessProfileId, participantBId) WHERE channel='CUSTOMER_SUPPORT'
    // makes one-thread-per-(business, customer) a DATABASE invariant. Legacy
    // rows (channel NULL) are located without the discriminator.
    async _findConversation(businessProfileId, participantUserId) {
        const canonical = await this.prisma.businessConversation.findFirst({
            where: {
                businessProfileId,
                channel: 'CUSTOMER_SUPPORT',
                participantBId: participantUserId,
            },
            orderBy: { createdAt: 'asc' },
        });
        if (canonical) return canonical;
        return this.prisma.businessConversation.findFirst({
            where: {
                businessProfileId,
                channel: null,
                OR: [{ participantAId: participantUserId }, { participantBId: participantUserId }],
            },
            orderBy: { createdAt: 'asc' },
        });
    }

    // Access rule for a support thread. r36/P0: business-side authority is
    // STAFF-ONLY — a suspended/terminated employee is a former participantA
    // without a staff context and loses all business-side access; the
    // customer (participantB) is the only non-staff reader/writer.
    _supportThreadAccess(conv, user, staff) {
        if (staff) return true;
        return conv.participantBId === user.id;
    }

    // GET /thread — two authority paths:
    //   staff: the caller's server-derived context covers this business;
    //   customer: the caller PARTICIPATES in the exact conversation.
    // limit: only the newest so many, oldest first; before: those older than
    // that moment. Without a limit everything, as the portal asks.
    async thread({ user, businessId, userId, limit = null, before = null, adminScope = null }) {
        const targetUserId = parseUserId(userId);
        if (!businessId || typeof businessId !== 'string' || !businessId.trim()) {
            throw fail(400, 'INVALID_INPUT', 'businessId required');
        }
        const bizId = businessId.trim();
        const take = limit === null || limit === undefined || limit === '' ? null : Number(limit);
        if (take !== null && !(Number.isInteger(take) && take >= 1 && take <= PAGE_MAX)) throw fail(400, 'INVALID_INPUT', `limit is 1 to ${PAGE_MAX}.`);
        const until = before ? new Date(String(before)) : null;
        if (until && Number.isNaN(until.getTime())) throw fail(400, 'INVALID_INPUT', 'before must be a moment.');
        const conv = await this._findConversation(bizId, targetUserId);
        if (!conv) return { messages: [], more: false };

        const staff = await this._isStaffOf(user, bizId, adminScope);
        const isSupportThread = conv.channel === 'CUSTOMER_SUPPORT';
        const allowed = isSupportThread
            ? this._supportThreadAccess(conv, user, staff)
            : (staff || conv.participantAId === user.id || conv.participantBId === user.id);
        if (!allowed) {
            // No authority over this business and no durable participant slot:
            // the thread simply does not exist for this caller.
            throw fail(403, 'FORBIDDEN', 'Not authorized to read this conversation.');
        }

        const read = await this.prisma.message.findMany({
            where: { conversationId: conv.conversationId, ...(until ? { createdAt: { lt: until } } : {}) },
            orderBy: { createdAt: take ? 'desc' : 'asc' },
            ...(take ? { take: take + 1 } : {}),
            ...(staff ? { include: { sender: { select: STAFF_NAME } } } : {}),
        });
        const more = take !== null && read.length > take;
        const messages = take ? read.slice(0, take).reverse() : read;
        return {
            messages: messages.map((msg) => (staff
                ? this._staffMessage(msg, user.id, targetUserId)
                : this._messageSummary(msg, user.id, false))),
            more,
        };
    }

    // POST /send — staff may open a conversation with a customer of THEIR
    // business; everyone else may only write into a conversation they
    // PARTICIPATE in. Duplicate conversation creation converges.
    // localId: the same one on a second try answers with the first message.
    async send({ user, businessId, userId, text, localId: rawLocalId = null, adminScope = null }) {
        const targetUserId = parseUserId(userId);
        if (!businessId || typeof businessId !== 'string' || !businessId.trim()) {
            throw fail(400, 'INVALID_INPUT', 'businessId required');
        }
        const bizId = businessId.trim();
        if (!text || typeof text !== 'string' || !text.trim()) {
            throw fail(400, 'INVALID_INPUT', 'Message text required');
        }
        const content = text.trim().slice(0, 4000);
        const { ok, localId } = readLocalId(rawLocalId);
        if (!ok) throw fail(400, LOCAL_ID_REFUSAL.code, LOCAL_ID_REFUSAL.message);

        const staff = await this._isStaffOf(user, bizId, adminScope);
        if (!staff) {
            // Customer path: may only message inside the exact support
            // conversation where the caller IS the durable customer
            // (participantB). Cannot CREATE a BusinessConversation, cannot
            // substitute another customer's id, and a former staff member
            // (suspended/terminated) has no path back in.
            const conv = await this._findConversation(bizId, targetUserId);
            if (!conv || !this._supportThreadAccess(conv, user, false)) {
                throw fail(403, 'FORBIDDEN', 'Not authorized to message this business conversation.');
            }
            await assertRiderNotBlocked(this.prisma, { businessProfileId: bizId, riderId: user.id });
            return this._appendMessage({ conv, senderId: user.id, content, localId, viewerIsStaff: false });
        }

        await assertRiderNotBlocked(this.prisma, { businessProfileId: bizId, riderId: targetUserId, staffId: user.id });
        // Staff path — serialize conversation creation per business.
        const conv = await this._ensureSupportThread(bizId, targetUserId, { openerId: user.id, createdById: user.id });
        return this._appendMessage({ conv, senderId: user.id, content, localId, viewerIsStaff: true });
    }

    // The one support thread between a business and a customer, created if
    // there is none. Serialized per business: concurrent creators converge.
    // supportOnly: never attach to a legacy (channel NULL) row; refuse instead.
    async _ensureSupportThread(bizId, targetUserId, { openerId, createdById, supportOnly = false }) {
        return this.prisma.$transaction(async (tx) => {
            // Row lock on the business: concurrent creators converge.
            const locked = await tx.$queryRawUnsafe(
                'SELECT "id" FROM "BusinessProfile" WHERE "id" = $1 FOR UPDATE',
                bizId,
            );
            if (!locked || locked.length === 0) throw fail(404, 'BUSINESS_NOT_FOUND', 'Business not found.');

            // r38/P1 — CANONICAL-FIRST THREAD ROUTING. The old lookup
            // matched the target in EITHER participant slot of ANY channel:
            // a customer who happens to sit in participantA of an unrelated
            // legacy/business conversation made staff sends attach to that
            // wrong thread. The canonical CUSTOMER_SUPPORT thread (durable
            // customer slot = participantB) is located FIRST; the legacy
            // fallback only applies under the explicit legacy semantic that
            // the target occupies the CUSTOMER slot (participantB). A
            // participantA match is NEVER treated as the customer.
            let existing = await tx.businessConversation.findFirst({
                where: {
                    businessProfileId: bizId,
                    channel: 'CUSTOMER_SUPPORT',
                    participantBId: targetUserId,
                },
                orderBy: { createdAt: 'asc' },
            });
            if (!existing && supportOnly) {
                await this._refuseLegacyThread(tx, bizId, targetUserId);
            } else if (!existing) {
                existing = await tx.businessConversation.findFirst({
                    where: {
                        businessProfileId: bizId,
                        channel: null,
                        participantBId: targetUserId,
                    },
                    orderBy: { createdAt: 'asc' },
                });
            }
            if (!existing) {
                const customer = await tx.user.findUnique({ where: { id: targetUserId }, select: { id: true } });
                if (!customer) throw fail(404, 'USER_NOT_FOUND', 'Recipient not found.');
                const conversation = await tx.conversation.create({ data: { type: 'BUSINESS' } });
                try {
                    existing = await tx.businessConversation.create({
                        data: {
                            businessProfileId: bizId,
                            conversationId: conversation.id,
                            participantAId: openerId, // the staff member, or the owner for a guest
                            participantBId: targetUserId, // the customer (durable slot)
                            createdBy: createdById,
                            // Canonical channel — the partial unique index on
                            // (businessProfileId, participantBId) makes the
                            // one-thread-per-(business, customer) invariant a
                            // database constraint, not just a code path.
                            channel: 'CUSTOMER_SUPPORT',
                        },
                    });
                } catch (e) {
                    if (e.code === 'P2002') {
                        // Lost the create race: converge on the winner.
                        existing = await tx.businessConversation.findFirst({
                            where: {
                                businessProfileId: bizId,
                                channel: 'CUSTOMER_SUPPORT',
                                participantBId: targetUserId,
                            },
                            orderBy: { createdAt: 'asc' },
                        });
                        if (!existing) throw e;
                    } else {
                        throw e;
                    }
                }
            }
            return existing;
        });
    }

    // A hotel guest messages the front desk (routes/stayRoutes.js, which has
    // already checked the caller has a stay there). The guest may open the
    // support thread with that business, as staff can; the business side of
    // it is the owner, and every member of staff with customers.messages
    // reads and answers it in the portal as any other customer thread.
    async guestOpensThread({ user, businessProfileId, ownerId, text }) {
        if (!text || typeof text !== 'string' || !text.trim()) {
            throw fail(400, 'INVALID_INPUT', 'Message text required');
        }
        const content = text.trim().slice(0, 4000);
        const conv = await this._ensureSupportThread(businessProfileId, user.id, { openerId: ownerId, createdById: user.id });
        if (!this._supportThreadAccess(conv, user, false)) {
            throw fail(403, 'FORBIDDEN', 'Not authorized to message this business conversation.');
        }
        return this._appendMessage({ conv, senderId: user.id, content, viewerIsStaff: false });
    }

    // A legacy row (channel NULL) does not say whether it is a customer or a
    // staff conversation. The customer product surface neither reads it nor
    // opens a second thread beside it, which would hide its history from the
    // portal (the staff read is canonical-first).
    async _refuseLegacyThread(db, businessProfileId, userId) {
        const legacy = await db.businessConversation.findFirst({
            where: {
                businessProfileId,
                channel: null,
                OR: [{ participantAId: userId }, { participantBId: userId }],
            },
            select: { id: true },
        });
        if (legacy) {
            throw fail(409, 'SUPPORT_THREAD_AMBIGUOUS', 'You have an older conversation with this store that cannot be continued here.');
        }
    }

    // POST /product-question: a customer asks a shop about a product on its
    // public shelf. The caller is always the customer. This is the customer
    // counterpart of guestOpensThread: the product is the reason the caller
    // may open the support thread, and the business side of it is the owner.
    async askAboutProduct({ user, businessId, productId, text, menu = false }) {
        const bizId = requireId(businessId, 'businessId');
        const itemId = requireId(productId, 'productId');
        const question = requireId(text, 'Message text').slice(0, 4000);

        const business = await this.prisma.businessProfile.findUnique({
            where: { id: bizId },
            select: { ...PROFILE_SELECT, userId: true, isSuspended: true },
        });
        // The client may ask about a menu item, but only the server can
        // decide whether this business actually operates a restaurant.
        const vertical = business && resolveExperience(business).vertical;
        const dish = menu === true && vertical === 'FOOD_BEVERAGE';
        if (!business || business.isSuspended || (!dish && vertical !== 'RETAIL')) {
            throw fail(404, 'STORE_NOT_FOUND', 'Store not found.');
        }
        if (business.userId === user.id) {
            throw fail(403, 'OWN_STORE', 'You cannot send a question to your own store.');
        }
        const product = await this.prisma.businessProduct.findFirst({
            where: onShelfWhere(bizId, {
                id: itemId,
                ...(dish ? { OR: [
                    { catalogSectionId: null },
                    { catalogSection: { businessProfileId: bizId, isActive: true } },
                ] } : {}),
            }),
            select: { name: true },
        });
        if (!product) throw fail(404, 'PRODUCT_NOT_FOUND', 'This product is not in the shop.');

        const conv = await this._ensureSupportThread(bizId, user.id, {
            openerId: business.userId, createdById: user.id, supportOnly: true,
        });
        // The portal shows only the text, so the text names the product.
        const label = product.name.length > PRODUCT_LABEL_MAX
            ? `${product.name.slice(0, PRODUCT_LABEL_MAX - 1).trimEnd()}…`
            : product.name;
        const { message } = await this._appendMessage({
            conv, senderId: user.id, content: `About ${label}: ${question}`, viewerIsStaff: false, about: label,
        });
        return { message: customerMessage(message) };
    }

    async askAboutCart({ user, businessId, text, items, expectedTotalGhs, localId: retry }) {
        const bizId = requireId(businessId, 'businessId');
        const question = requireId(text, 'Message text');
        const { ok, localId } = readLocalId(retry);
        if (!ok || !localId || question.length > 2000) throw fail(400, 'INVALID_INPUT', 'Check your message and try again.');
        const business = await this.prisma.businessProfile.findUnique({
            where: { id: bizId }, select: { ...PROFILE_SELECT, userId: true, isSuspended: true },
        });
        if (!business || business.isSuspended || !['RETAIL', 'FOOD_BEVERAGE'].includes(resolveExperience(business).vertical)) {
            throw fail(404, 'STORE_NOT_FOUND', 'Store not found.');
        }
        if (business.userId === user.id) throw fail(403, 'OWN_STORE', 'You cannot ask your own store.');
        await assertRiderNotBlocked(this.prisma, { businessProfileId: bizId, riderId: user.id });
        const snapshot = await carts.snapshot(this.prisma, { businessProfileId: bizId, customerId: user.id, items, expectedTotalGhs });
        const conv = await this._ensureSupportThread(bizId, user.id, {
            openerId: business.userId, createdById: user.id, supportOnly: true,
        });
        const units = snapshot.items.reduce((sum, l) => sum + l.quantity, 0);
        const content = 'About my cart (' + units + (units === 1 ? ' item' : ' items') + ', GH₵' + snapshot.totalGhs + ')\n' + question;
        const { message } = await this._appendMessage({
            conv, senderId: user.id, content, viewerIsStaff: false, localId, about: 'a cart',
            commitCart: (tx, created) => tx.cartOffer.create({
                data: { ...snapshot, messageId: created.id, conversationId: conv.conversationId },
            }),
        });
        const saved = await this.prisma.cartOffer.findUnique({ where: { messageId: message.id } });
        if (!saved || saved.signature !== snapshot.signature || message.text !== content) {
            throw fail(409, 'CART_CHANGED', 'This request has already been used for another message.');
        }
        return { message: customerMessage(message) };
    }

    async _cartAccess({ user, businessId, userId, adminScope }) {
        const businessProfileId = requireId(businessId, 'businessId');
        const customerId = parseUserId(userId);
        const context = await this._resolveStaffContext(user, businessProfileId, adminScope);
        const conv = await this._findConversation(businessProfileId, customerId);
        if (!conv || conv.channel !== 'CUSTOMER_SUPPORT' || conv.participantBId !== customerId) {
            throw fail(404, 'THREAD_NOT_FOUND', 'Conversation not found.');
        }
        const scope = { businessProfileId, customerId, conversationId: conv.conversationId };
        await assertRiderNotBlocked(this.prisma, { businessProfileId, riderId: customerId, staffId: user.id });
        const rights = context.isBusinessOwner ? ['*'] : await resolvePermissions(this.prisma, user.id, businessProfileId);
        const active = context.isBusinessOwner || await this.prisma.businessEmployee.findFirst({
            where: { businessProfileId, userId: user.id, status: 'ACTIVE' }, select: { id: true },
        });
        const canOffer = Boolean(active && !context.isAdminImpersonation && user.id !== customerId &&
            (rights.includes('*') || rights.includes('marketing.promotions.manage')));
        return { conv, scope, canOffer };
    }

    async cartQuestions(args) {
        const { scope, canOffer } = await this._cartAccess(args);
        const rows = await this.prisma.cartOffer.findMany({ where: scope, orderBy: { createdAt: 'desc' }, take: 30 });
        const completedPurchases = canOffer && rows.length ? await completedCartPurchases(this.prisma, scope) : null;
        return { canOffer, completedPurchases, carts: rows.map(carts.view) };
    }

    async offerCart(args) {
        const { conv, scope, canOffer } = await this._cartAccess(args);
        if (!canOffer) throw fail(403, 'OFFER_FORBIDDEN', 'Only a store manager with promotions access can offer a price.');
        const { user, offeredTotalGhs } = args;
        const row = await carts.review(this.prisma, {
            ...scope, cartId: requireId(args.cartId, 'cartId'), offeredTotalGhs,
        });
        let cart;
        await this._appendMessage({
            conv, senderId: user.id, viewerIsStaff: true,
            content: 'We can offer GH₵' + offeredTotalGhs + ' for your GH₵' + carts.view(row).totalGhs +
                ' cart. Open the same cart to review the price before checkout.',
            commitCart: async tx => {
                // A role can be revoked during the reprice. No message should
                // announce an offer unless that same transaction can issue it.
                const fresh = await new BusinessDirectMessageService(tx)._cartAccess(args);
                if (!fresh.canOffer || fresh.scope.conversationId !== row.conversationId) {
                    throw fail(403, 'OFFER_FORBIDDEN', 'Check your store access again.');
                }
                cart = await carts.issue(tx, row, offeredTotalGhs, user.id);
            },
        });
        return { cart };
    }

    // POST /trip-question: a passenger asks a coach operator about a trip.
    // The trip is the reason the caller may open the support thread: one that
    // is still to leave, or one the caller has a booking on (whatever became
    // of it, so a bag left on the coach can be asked about).
    async askAboutTrip({ user, businessId, tripId, text }) {
        const bizId = requireId(businessId, 'businessId');
        const id = requireId(tripId, 'tripId');
        const question = requireId(text, 'Message text');
        if (question.length > 4000) throw fail(400, 'TOO_LONG', 'Keep messages to 4000 characters.');

        const trip = await this.prisma.transitTrip.findFirst({
            where: { id, businessProfileId: bizId },
            select: {
                origin: true, destination: true, departureAt: true, status: true,
                businessProfile: { select: { userId: true, isSuspended: true } },
            },
        });
        if (!trip || trip.businessProfile.isSuspended) throw fail(404, 'TRIP_NOT_FOUND', 'Trip not found.');
        const ownerId = trip.businessProfile.userId;
        if (ownerId === user.id) throw fail(403, 'OWN_BUSINESS', 'You cannot send a question to your own business.');
        const open = !CLOSED_TRIP_STATUSES.includes(trip.status) && trip.departureAt > new Date();
        if (!open && !(await this.prisma.transitBooking.findFirst({
            where: { tripId: id, businessProfileId: bizId, customerId: user.id }, select: { id: true },
        }))) {
            throw fail(409, 'TRIP_CLOSED', 'This trip is no longer open. Ask about another departure.');
        }
        await assertCanContact(this.prisma, user.id, ownerId);

        const conv = await this._ensureSupportThread(bizId, user.id, {
            openerId: ownerId, createdById: user.id, supportOnly: true,
        });
        // The portal shows only the text, so the text names the trip.
        const label = `${shorten(trip.origin, PLACE_LABEL_MAX)} to ${shorten(trip.destination, PLACE_LABEL_MAX)}, ${departureLabel(trip.departureAt)}`;
        const { message } = await this._appendMessage({
            conv, senderId: user.id, content: `About ${label}: ${question}`, viewerIsStaff: false, about: label,
        });
        return { message: customerMessage(message) };
    }

    // The customer inbox only exposes businesses with a message on the
    // explicit support channel. Legacy and internal conversations stay out.
    async customerInbox({ user }) {
        const rows = await this.prisma.businessConversation.findMany({
            where: {
                participantBId: user.id, channel: 'CUSTOMER_SUPPORT',
                lastMessagePreview: { not: null }, businessProfile: { userId: { not: user.id } },
            },
            select: {
                conversationId: true, lastMessageAt: true, lastMessagePreview: true,
                businessProfile: { select: { id: true, businessName: true, isTesting: true, logoUrl: true, isSuspended: true } },
            },
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            take: 50,
        });
        const unread = rows.length ? await this._unreadByCustomer(user.id) : new Map();
        return { conversations: rows.map(({ businessProfile: b, conversationId, lastMessageAt, lastMessagePreview }) => ({
            businessId: b.id, businessName: b.businessName, logoUrl: b.logoUrl,
            canReply: !b.isSuspended, lastMessageAt, lastMessagePreview,
            unreadCount: unread.get(conversationId) ?? 0,
        })) };
    }

    // What businesses wrote to this customer that the customer has not opened,
    // per conversation. Answering counts as having read what stood before it.
    async _unreadByCustomer(userId) {
        const rows = await this.prisma.$queryRaw`
            SELECT bc."conversationId" AS id, COUNT(m."id")::int AS n
              FROM "BusinessConversation" bc
              JOIN "BusinessProfile" b ON b."id" = bc."businessProfileId" AND b."userId" <> bc."participantBId"
              JOIN "Message" m ON m."conversationId" = bc."conversationId"
                              AND m."senderId" IS DISTINCT FROM bc."participantBId"
                              AND m."status" <> 'read' AND m."deletedAt" IS NULL
             WHERE bc."participantBId" = ${userId} AND bc."channel" = 'CUSTOMER_SUPPORT'
               AND NOT EXISTS (
                     SELECT 1 FROM "Message" a
                      WHERE a."conversationId" = bc."conversationId" AND a."senderId" = bc."participantBId"
                        AND a."createdAt" > m."createdAt")
             GROUP BY 1`;
        return new Map(rows.map((row) => [row.id, row.n]));
    }

    // GET /my-unread: the number on the Chats button and on the Marketplace tab.
    async customerUnread({ user }) {
        const counts = await this._unreadByCustomer(user.id);
        return { unreadCount: [...counts.values()].reduce((sum, n) => sum + n, 0) };
    }

    // POST /my-thread/read: the caller has the chat with this business in front
    // of them. The app says so itself: reading the thread in the background is
    // not the same as the person seeing it.
    async customerRead({ user, businessId, messageIds }) {
        // Only older clients omit messageIds. Never let an empty or malformed
        // acknowledgement fall back to marking the entire thread read.
        if (messageIds !== undefined && (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > PAGE_MAX
            || messageIds.some((id) => typeof id !== 'string' || !id.trim()))) {
            throw fail(400, 'INVALID_INPUT', `Provide between 1 and ${PAGE_MAX} message IDs.`);
        }
        const conv = await this.prisma.businessConversation.findFirst({
            where: { businessProfileId: requireId(businessId, 'businessId'), channel: 'CUSTOMER_SUPPORT', participantBId: user.id },
            orderBy: { createdAt: 'asc' }, select: { conversationId: true },
        });
        if (conv) {
            await this.prisma.message.updateMany({
                where: {
                    conversationId: conv.conversationId, status: { not: 'read' },
                    // IDs narrow this customer's own thread only. A newer reply
                    // can arrive even in the same millisecond as a visible one.
                    ...(messageIds === undefined ? {} : { id: { in: messageIds }, deletedAt: null }),
                    OR: [{ senderId: null }, { senderId: { not: user.id } }],
                },
                data: { status: 'read' },
            });
        }
        return this.customerUnread({ user });
    }

    async customerReply({ user, businessId, text }) {
        const id = requireId(businessId, 'businessId');
        const content = requireId(text, 'Message text');
        if (content.length > 4000) throw fail(400, 'TOO_LONG', 'Keep messages to 4000 characters.');
        let conv = await this.prisma.businessConversation.findFirst({
            where: {
                participantBId: user.id, channel: 'CUSTOMER_SUPPORT', businessProfileId: id,
                lastMessagePreview: { not: null },
                businessProfile: { isSuspended: false, userId: { not: user.id } },
            },
            orderBy: { createdAt: 'asc' },
        });
        if (!conv) {
            // Existing clients prefix the first order question with the public
            // reference. It is a lookup hint only. Check the signed-in buyer,
            // shop and fulfilment against the same order before opening chat.
            const orderRef = /^Order ([A-Za-z0-9][A-Za-z0-9_-]{1,63}): \S/.exec(content)?.[1];
            const order = orderRef && !isTillOrder({ orderRef }) && await this.prisma.businessOrder.findFirst({
                where: {
                    orderRef, customerId: user.id, businessProfileId: id, fulfilment: { not: null },
                    businessProfile: { isSuspended: false, userId: { not: user.id } },
                },
                select: { businessProfile: { select: { userId: true } } },
            });
            if (!order) throw fail(404, 'NO_THREAD', 'No active support conversation.');
            await assertRiderNotBlocked(this.prisma, { businessProfileId: id, riderId: user.id });
            conv = await this._ensureSupportThread(id, user.id, {
                openerId: order.businessProfile.userId, createdById: user.id, supportOnly: true,
            });
        } else {
            await assertRiderNotBlocked(this.prisma, { businessProfileId: id, riderId: user.id });
        }
        const { message } = await this._appendMessage({ conv, senderId: user.id, content, viewerIsStaff: false });
        return { message: customerMessage(message) };
    }

    // GET /my-thread: the caller's own support thread with a business. It
    // stays readable after a product is unlisted or the store is suspended.
    async myThread({ user, businessId }) {
        const bizId = requireId(businessId, 'businessId');
        const business = await this.prisma.businessProfile.findUnique({ where: { id: bizId }, select: { userId: true, bizId: true, isSuspended: true } });
        if (!business) throw fail(404, 'STORE_NOT_FOUND', 'Store not found.');
        if (business.userId === user.id) throw fail(403, 'OWN_STORE', 'Read your store messages in the business inbox.');

        // Public storefront links use the advertised code. Never route with the internal chat key.
        const storefront = business.bizId && !business.isSuspended ? { bizId: business.bizId } : {};
        const conv = await this.prisma.businessConversation.findFirst({
            where: { businessProfileId: bizId, channel: 'CUSTOMER_SUPPORT', participantBId: user.id },
            orderBy: { createdAt: 'asc' },
        });
        if (!conv) {
            await this._refuseLegacyThread(this.prisma, bizId, user.id);
            return { ...storefront, messages: [] };
        }
        const messages = await this.prisma.message.findMany({
            where: { conversationId: conv.conversationId },
            orderBy: { createdAt: 'asc' },
        });
        const orders = await carts.customerOrderLinks(this.prisma, {
            businessProfileId: bizId, customerId: user.id, conversationId: conv.conversationId, messages,
        });
        return { ...storefront, messages: messages.map(msg => {
            const message = customerMessage(this._messageSummary(msg, user.id, false));
            const cartOrder = orders.get(msg.id);
            return cartOrder ? { ...message, cartOrder } : message;
        }) };
    }

    // One transaction: the message AND the conversation preview commit together.
    async _appendMessage({ conv, senderId, content, viewerIsStaff, localId = null, about = null, commitCart = null }) {
        const scope = { conversationId: conv.conversationId, senderId };
        const store = (db) => db.message.create({
            data: { ...scope, messageType: 'TEXT', content, ...(localId ? { localId, sendOnceId: localId } : {}) },
        });
        const write = (keep) => this.prisma.$transaction(async (tx) => {
            const message = await keep(tx);
            if (commitCart) await commitCart(tx, message);
            await tx.businessConversation.update({
                where: { id: conv.id },
                data: {
                    lastMessageAt: new Date(),
                    lastMessagePreview: chatPreview(content, 200),
                },
            });
            return message;
        });
        // The message is written inside the transaction; when this localId is
        // already there, the whole of it is undone and the first one answers.
        const { message: result, repeated } = await createOnce(
            { create: () => write(store), findFirst: (args) => this.prisma.message.findFirst(args) },
            { scope, localId, data: {} },
        );
        const answer = {
            message: {
                id: result.id,
                text: result.content,
                createdAt: result.createdAt,
                senderId: result.senderId,
                senderType: viewerIsStaff ? 'business' : 'user',
            },
            conversation: conv,
        };
        if (repeated) return answer;

        await this.publishMessage(conv, result, viewerIsStaff);
        // And a notice, for an app that is closed. Not waited for.
        if (this.app) setImmediate(() => storeChatNotices.tellOtherSide(this.app, { conversation: conv, message: result, about }));
        return answer;
    }

    // Older business routes still require participation. Opening a customer
    // chat is not a permanent grant to read it after a change of duties.
    async participantFilter(user, businessProfileId, adminScope) {
        const where = { businessProfileId, OR: [{ participantAId: user.id }, { participantBId: user.id }] };
        if (!businessProfileId) throw fail(403, 'FORBIDDEN', 'Business required.');
        if (!(await this._isStaffOf(user, businessProfileId, adminScope))) {
            where.AND = [{ OR: [{ channel: null }, { channel: 'INTERNAL' }] }];
        }
        return where;
    }

    async publishMessage(conv, message, viewerIsStaff, { legacy = false } = {}) {
        if (!this.io) return;
        const support = conv.channel === 'CUSTOMER_SUPPORT';
        const recipients = new Set([conv.participantBId]);
        if (!support) recipients.add(conv.participantAId);
        else {
            try {
                const people = await whoCanAnswer(this.prisma, {
                    businessProfileId: conv.businessProfileId, rights: [MESSAGES_RIGHT],
                });
                for (const person of people) recipients.add(person.userId);
            } catch (err) {
                logger.warn({ err: err.message }, '[businessChats] could not resolve current responders');
            }
        }
        recipients.delete(message.senderId);
        const payload = {
            conversationId: conv.conversationId,
            message: { id: message.id, text: message.content, createdAt: message.createdAt,
                senderId: message.senderId, senderType: viewerIsStaff ? 'business' : 'user' },
        };
        for (const id of recipients) {
            const room = this.io.to(`user_${id}`);
            if (!legacy) room.emit('new_message', { message });
            room.emit('biz_new_message', payload);
            if (support && id !== conv.participantBId) {
                room.emit('customer_chat_changed', { businessId: conv.businessProfileId, customerId: conv.participantBId });
            }
        }
    }
}

module.exports = { BusinessDirectMessageService, assertRiderNotBlocked };
