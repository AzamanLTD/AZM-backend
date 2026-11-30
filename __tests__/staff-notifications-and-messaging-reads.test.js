// =============================================================================
// People the server wrongly refused.
//
// C1. GET /api/business/notifications (and unread-count, read, read-all)
//     answered 403 "You do not own a business profile." to staff, although
//     the staff permission templates grant notifications.view. Staff holding
//     it now read and mark the business's notifications; the owner is
//     unchanged; staff without it are refused.
// C2. GET /api/business-os/messaging-config, /messaging-config/preferences
//     and /messaging-stats found the business by the caller's ownership, so
//     staff with settings.manage (and an admin looking in) were told "not
//     connected" and zeros. They now run requirePermission('settings.manage')
//     and read the business it resolved.
// Real controllers, routers and requirePermission; Prisma is a stub that
// refuses what Prisma refuses.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-staff-reads';
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const OWNER = 1;
const SUPERVISOR = 2;   // notifications.view, settings.manage
const COOK = 3;         // neither
const STAFF = { [SUPERVISOR]: ['notifications.view', 'settings.manage'], [COOK]: ['restaurant.kitchen.view'] };

function db(extra = {}) {
    return schemaCheckedPrisma({
        businessProfile: {
            findFirst: async ({ where }) => ((where.userId === OWNER || where.id === 'bp-1') ? { id: 'bp-1', userId: OWNER } : null),
            findUnique: async ({ where }) => (where.id === 'bp-1' ? { id: 'bp-1', userId: OWNER } : null),
        },
        businessEmployee: {
            findFirst: async ({ where }) => (STAFF[where.userId] ? { businessProfileId: 'bp-1', businessProfile: { id: 'bp-1' } } : null),
            findUnique: async ({ where }) => {
                const userId = where.businessProfileId_userId.userId;
                return STAFF[userId] ? { permissions: STAFF[userId], status: 'ACTIVE', role: 'SUPERVISOR' } : null;
            },
        },
        businessNotification: {
            findMany: async () => [{ id: 'n1', title: 'New order', createdAt: new Date() }],
            count: async () => 4,
        },
        ...extra,
    });
}

describe('C1. business notifications', () => {
    const ctrl = require('../controllers/bizNotificationController');
    const call = async (fn, userId, extra = {}) => {
        const prisma = db();
        let status = 200; let body;
        await ctrl[fn]({ app: { get: (k) => (k === 'prisma' ? prisma : null) }, user: { id: userId }, query: {}, params: {}, ...extra },
            { status(c) { status = c; return this; }, json(b) { body = b; return this; } });
        return { status, body };
    };

    test('staff with notifications.view read the feed and the unread count', async () => {
        const feed = await call('getNotifications', SUPERVISOR);
        expect(feed.status).toBe(200);
        expect(feed.body.notifications).toHaveLength(1);
        const count = await call('getUnreadCount', SUPERVISOR);
        expect(count.body).toEqual({ success: true, count: 4 });
    });

    test('the owner is unchanged', async () => {
        expect((await call('getNotifications', OWNER)).status).toBe(200);
    });

    test('staff without notifications.view are refused', async () => {
        const out = await call('getNotifications', COOK);
        expect(out.status).toBe(403);
    });
});

describe('C2. messaging reads', () => {
    const express = require('express');
    const request = require('supertest');
    jest.doMock('../middleware/authMiddleware', () => ({
        protect: (req, res, next) => { req.user = { id: Number(req.get('x-user')), role: 'USER' }; next(); },
        adminOnly: (req, res, next) => next(),
    }));
    jest.doMock('../middleware/banGuardMiddleware', () => ({ protectActive: (req, res, next) => next(), checkBan: (req, res, next) => next() }));

    function app() {
        jest.resetModules();
        const router = require('../routes/businessOSRoutes');
        const a = express();
        a.set('prisma', db({
            businessMessagingConfig: { findUnique: async ({ where }) => (where.businessProfileId === 'bp-1' ? { waConnected: true, waPhoneNumber: '+233200000000', smsConnected: false } : null) },
            businessNotificationPreference: { findUnique: async () => ({ preferences: { orders: ['whatsapp'] } }) },
            businessMessageLog: { findMany: async () => [{ channel: 'whatsapp', costGhs: '0.40', status: 'SENT' }] },
        }));
        a.use('/api/business-os', router);
        return a;
    }

    test('staff with settings.manage see the business\'s real connection, preferences and costs', async () => {
        const a = app();
        const config = await request(a).get('/api/business-os/messaging-config').set('x-user', String(SUPERVISOR));
        expect(config.status).toBe(200);
        expect(config.body.waConnected).toBe(true);
        const prefs = await request(a).get('/api/business-os/messaging-config/preferences').set('x-user', String(SUPERVISOR));
        expect(prefs.body.preferences).toEqual({ orders: ['whatsapp'] });
        const stats = await request(a).get('/api/business-os/messaging-stats').set('x-user', String(SUPERVISOR));
        expect(stats.body).toEqual(expect.objectContaining({ whatsapp: 0.4, messages: 1 }));
    });

    test('staff without settings.manage are refused, not shown zeros', async () => {
        const res = await request(app()).get('/api/business-os/messaging-config').set('x-user', String(COOK));
        expect(res.status).toBe(403);
    });
});
