// =============================================================================
// GET /api/storefront/me/experience answers a missing-themes failure as
// GET /api/storefront/me/draft does, and nothing else that way.
//
// With no storefront theme installed, making a business's first draft fails
// ("No active themes found ..."). /me/draft answered 400 with that message;
// /me/experience passed the error to the app's error handler, which answered
// 500, so the portal showed a server fault for a setup problem. That fix
// answered every draft failure with its own status (or 400) and its own
// message, so a database error reached the client as is. Only the
// missing-themes failure is a 400 now; any other is a 500 with a generic
// message. Both routes run for real here, mounted as the registry mounts
// them, with a Prisma stand-in that has no themes.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 801;
const BIZ = 'biz-no-themes';

function app({ themes = [] } = {}) {
    const business = { id: BIZ, userId: OWNER, category: 'RETAIL', businessMeta: {} };
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: {
            findFirst: jest.fn(async ({ where } = {}) => ((where.id === undefined || where.id === BIZ) && (where.userId === undefined || where.userId === OWNER) ? business : null)),
            findUnique: jest.fn(async ({ where, select } = {}) => (where.id === BIZ
                ? (select ? Object.fromEntries(Object.keys(select).map((k) => [k, business[k]])) : business)
                : null)),
        },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        businessStorefrontLayout: { findUnique: jest.fn(async () => null), create: jest.fn() },
        businessStorefrontTheme: { findFirst: jest.fn(async () => themes[0] || null) },
        $queryRawUnsafe: jest.fn(async () => [{ locked: 1 }]),
    };
    prisma.$transaction = jest.fn(async (fn) => fn(prisma));
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    // In the registry's order (src/routes/index.js).
    a.use('/api/storefront', require('../routes/storefrontExperienceRoutes'));
    a.use('/api/storefront', require('../routes/storefrontDraftBootstrapSafeRoutes'));
    // The app's error handler answers anything passed to it with 500.
    a.use((err, req, res, next) => res.status(500).json({ success: false, message: 'Internal server error' }));
    return { a, prisma };
}

const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;

describe('no storefront themes installed', () => {
    test('/me/experience answers as /me/draft: 400 and the reason', async () => {
        const { a, prisma } = app();
        const draft = await request(a).get('/api/storefront/me/draft').set('Authorization', auth);
        const experience = await request(a).get('/api/storefront/me/experience').set('Authorization', auth);
        expect(draft.status).toBe(400);
        expect(draft.body.message).toMatch(/No active themes found/);
        expect(experience.status).toBe(draft.status);
        expect(experience.body).toEqual({ success: false, message: draft.body.message });
        expect(prisma.businessStorefrontLayout.create).not.toHaveBeenCalled();
    });

    test('any other failure is a 500 with a generic message, never the database error', async () => {
        const { a, prisma } = app();
        const dbError = Object.assign(
            new Error('Invalid `prisma.businessStorefrontLayout.findUnique()` invocation: Can\'t reach database server at `db.internal:5432`'),
            { code: 'P1001', statusCode: 400 },
        );
        prisma.businessStorefrontLayout.findUnique.mockRejectedValue(dbError);
        const res = await request(a).get('/api/storefront/me/experience').set('Authorization', auth);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, message: 'The storefront could not be opened. Try again.' });
        expect(JSON.stringify(res.body)).not.toMatch(/prisma|database|P1001/i);
    });

    test('an error that only reads like the missing-themes one is not answered as it', async () => {
        const { a, prisma } = app();
        prisma.businessStorefrontLayout.findUnique.mockRejectedValue(new Error('No active themes found in replica'));
        const res = await request(a).get('/api/storefront/me/experience').set('Authorization', auth);
        expect(res.status).toBe(500);
    });
});
