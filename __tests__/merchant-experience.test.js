// =============================================================================
// Merchant experience: which vertical the app opens a store into.
//
//   GET /api/business/:bizId/experience (public)
//     -> { success, bizId, vertical, source: 'merchant' | 'category', options }
//   PUT /api/business-os/experience-vertical  { vertical: <category> | null }
//     (business auth, storefront.manage)
//
// The PUT runs through the REAL router with the REAL protect, protectActive
// and requirePermission; only Prisma is stubbed. The write is one guarded SQL
// statement, so here the stub stands in for its row count; the statement's
// guards are asserted on the SQL it is given.
// =============================================================================

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret-for-merchant-experience';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

const {
    resolveExperience, parseVerticalRequest, declaredVerticals, MerchantExperienceError, META_KEY,
} = require('../services/marketplace/merchantExperience');
const { VALID_CATEGORIES } = require('../services/businessService');

const RESTAURANT = {
    id: 'biz-A', bizId: 'BIZ-000000001', userId: 1, category: 'FOOD_BEVERAGE',
    offeredCategories: ['RETAIL'], businessMeta: null, isPausedByOwner: false, isSuspended: false,
};

describe('resolving the vertical', () => {
    test('no choice: the category, source category', () => {
        expect(resolveExperience(RESTAURANT)).toEqual({
            vertical: 'FOOD_BEVERAGE',
            source: 'category',
            options: { escrowProtectionAvailable: true, pausedByOwner: false },
        });
    });

    test('a choice among its declared offerings: source merchant', () => {
        const row = { ...RESTAURANT, businessMeta: { [META_KEY]: 'RETAIL' } };
        expect(resolveExperience(row)).toEqual(expect.objectContaining({ vertical: 'RETAIL', source: 'merchant' }));
    });

    test('choosing its own primary category is still the merchant\'s choice', () => {
        const row = { ...RESTAURANT, businessMeta: { [META_KEY]: 'FOOD_BEVERAGE' } };
        expect(resolveExperience(row)).toEqual(expect.objectContaining({ vertical: 'FOOD_BEVERAGE', source: 'merchant' }));
    });

    test.each([
        ['a category it no longer offers', 'HOSPITALITY'],
        ['a value that is not a category', 'HOTEL'],
        ['a non-string value', 7],
    ])('a stored choice that is %s reads as the category', (_label, stored) => {
        const row = { ...RESTAURANT, businessMeta: { [META_KEY]: stored } };
        expect(resolveExperience(row)).toEqual(expect.objectContaining({ vertical: 'FOOD_BEVERAGE', source: 'category' }));
    });

    test('a row whose category is not a known value has no vertical: null, not a guess', () => {
        const row = { ...RESTAURANT, category: 'SPACESHIPS', offeredCategories: [] };
        expect(resolveExperience(row)).toEqual(expect.objectContaining({ vertical: null, source: null }));
    });

    test('every vertical value is a BusinessCategory value from the schema enum', () => {
        const fs = require('fs');
        const path = require('path');
        const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
        const block = schema.match(/enum BusinessCategory \{([\s\S]*?)\}/)[1];
        const enumValues = block.split('\n').map((l) => l.trim()).filter((l) => /^[A-Z_]+$/.test(l));
        expect([...VALID_CATEGORIES].sort()).toEqual(enumValues.sort());
    });

    test('options come only from stored settings', () => {
        expect(resolveExperience({ ...RESTAURANT, businessMeta: { escrowProtection: { enabled: false } }, isPausedByOwner: true }).options)
            .toEqual({ escrowProtectionAvailable: false, pausedByOwner: true });
        // Not read means not known: null, not false.
        const { isPausedByOwner, ...noPause } = RESTAURANT;
        expect(resolveExperience(noPause).options.pausedByOwner).toBeNull();
        // Nothing else rides in from businessMeta.
        const opts = resolveExperience({ ...RESTAURANT, businessMeta: { portalLook: { accent: '#000000' }, serviceModes: ['DELIVERY'] } }).options;
        expect(Object.keys(opts).sort()).toEqual(['escrowProtectionAvailable', 'pausedByOwner']);
    });

    test('declared verticals: primary first, then offerings, no repeats or unknowns', () => {
        expect(declaredVerticals({ category: 'RETAIL', offeredCategories: ['RETAIL', 'NOPE', 'FOOD_BEVERAGE'] })).toEqual(['RETAIL', 'FOOD_BEVERAGE']);
    });
});

describe('what an owner may send', () => {
    test('a category, or null', () => {
        expect(parseVerticalRequest({ vertical: 'RETAIL' })).toBe('RETAIL');
        expect(parseVerticalRequest({ vertical: null })).toBeNull();
    });

    test.each([
        [null], [[]], [{}], [{ vertical: 'retail' }], [{ vertical: 'HOTEL' }], [{ vertical: 3 }],
        [{ vertical: 'RETAIL', serviceModes: ['DELIVERY'] }],
    ])('refuses %p', (body) => {
        expect(() => parseVerticalRequest(body)).toThrow(MerchantExperienceError);
    });
});

// ── GET /api/business/:bizId/experience ──────────────────────────────────────

function publicApp(rows) {
    const prisma = {
        businessProfile: { findUnique: jest.fn(async ({ where }) => rows.find((r) => r.bizId === where.bizId) || null) },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use('/api/business', require('../routes/businessRoutes'));
    return { a, prisma };
}

describe('GET /api/business/:bizId/experience', () => {
    test('public: no token needed; answers vertical, source and options', async () => {
        const row = { ...RESTAURANT, businessMeta: { [META_KEY]: 'RETAIL', escrowProtection: { enabled: false } } };
        const { a } = publicApp([row]);
        const res = await request(a).get(`/api/business/${row.bizId}/experience`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            success: true,
            bizId: row.bizId,
            vertical: 'RETAIL',
            source: 'merchant',
            options: { escrowProtectionAvailable: false, pausedByOwner: false },
        });
    });

    test('a business with no choice answers its category', async () => {
        const { a } = publicApp([RESTAURANT]);
        const res = await request(a).get(`/api/business/${RESTAURANT.bizId}/experience`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual(expect.objectContaining({ vertical: 'FOOD_BEVERAGE', source: 'category' }));
    });

    test('reads only the fields it needs (no owner or contact fields)', async () => {
        const { a, prisma } = publicApp([RESTAURANT]);
        await request(a).get(`/api/business/${RESTAURANT.bizId}/experience`);
        const { select } = prisma.businessProfile.findUnique.mock.calls[0][0];
        expect(Object.keys(select).sort()).toEqual(['bizId', 'businessMeta', 'category', 'id', 'isPausedByOwner', 'isSuspended', 'offeredCategories']);
    });

    test.each([
        ['an unknown', []],
        ['a suspended', [{ ...RESTAURANT, isSuspended: true }]],
    ])('a %s business is 404', async (_label, rows) => {
        const { a } = publicApp(rows);
        const res = await request(a).get(`/api/business/${RESTAURANT.bizId}/experience`);
        expect(res.status).toBe(404);
    });

    test('a database failure is a generic 500, no database text', async () => {
        const a = express();
        a.set('prisma', { businessProfile: { findUnique: jest.fn(async () => { throw new Error('relation "BusinessProfile" does not exist'); }) } });
        a.use('/api/business', require('../routes/businessRoutes'));
        const res = await request(a).get(`/api/business/${RESTAURANT.bizId}/experience`);
        expect(res.status).toBe(500);
        expect(res.body.message).not.toMatch(/relation/);
    });
});

// ── PUT /api/business-os/experience-vertical ─────────────────────────────────

const OWNER = { id: 1 };
const MANAGER = { id: 2 };    // storefront.manage
const CASHIER = { id: 3 };    // no storefront.manage
const STRANGER = { id: 4 };   // no business at all

const EMPLOYMENTS = {
    2: { businessProfileId: 'biz-A', userId: 2, status: 'ACTIVE', role: 'MANAGER', permissions: ['storefront.manage'] },
    3: { businessProfileId: 'biz-A', userId: 3, status: 'ACTIVE', role: 'STAFF', permissions: ['orders.view'] },
};

function businessApp({ stored = { ...RESTAURANT }, rowCount } = {}) {
    let row = { ...stored };
    const writes = { sql: [], audits: [] };
    const prisma = {
        user: {
            findUnique: jest.fn(async ({ where }) => ([1, 2, 3, 4].includes(Number(where.id))
                ? { id: Number(where.id), tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, role: 'USER' }
                : null)),
        },
        businessProfile: {
            findFirst: jest.fn(async ({ where }) => {
                if (where.userId !== undefined) return where.userId === row.userId ? { id: row.id, userId: row.userId } : null;
                return where.id === row.id ? { id: row.id, userId: row.userId } : null;
            }),
            findUnique: jest.fn(async ({ where }) => (where.id === row.id ? { ...row } : null)),
        },
        businessEmployee: {
            findFirst: jest.fn(async ({ where }) => {
                const e = EMPLOYMENTS[where.userId];
                return e ? { businessProfileId: e.businessProfileId, businessProfile: { id: e.businessProfileId } } : null;
            }),
            findUnique: jest.fn(async ({ where }) => {
                const w = where.businessProfileId_userId || {};
                const e = EMPLOYMENTS[w.userId];
                return e && e.businessProfileId === w.businessProfileId ? e : null;
            }),
        },
        // Stands in for the one guarded UPDATE: applies it as Postgres would
        // (the category guard included) unless a row count is forced.
        $executeRaw: jest.fn(async (sql) => {
            const text = sql.strings.join('?');
            writes.sql.push({ text, values: sql.values });
            const clearing = text.includes('"businessMeta" - ');
            if (rowCount !== undefined) return rowCount;
            if (clearing) {
                if (!row.businessMeta || typeof row.businessMeta !== 'object') return 0;
                const { [META_KEY]: _gone, ...rest } = row.businessMeta;
                row = { ...row, businessMeta: rest };
                return 1;
            }
            const vertical = sql.values.find((v) => VALID_CATEGORIES.has(v));
            if (!declaredVerticals(row).includes(vertical)) return 0;
            row = { ...row, businessMeta: { ...(row.businessMeta || {}), [META_KEY]: vertical } };
            return 1;
        }),
        auditLog: { create: jest.fn(async ({ data }) => { writes.audits.push(data); return { id: 'a1' }; }) },
    };
    const a = express();
    a.set('prisma', prisma);
    a.use(express.json());
    a.use('/api/business-os', require('../routes/businessOSRoutes'));
    return { a, prisma, writes, current: () => row };
}

const tokenFor = (user) => `Bearer ${jwt.sign({ id: user.id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const PUT = '/api/business-os/experience-vertical';

describe('PUT /api/business-os/experience-vertical', () => {
    test.each([['the owner', OWNER], ['staff with storefront.manage', MANAGER]])('%s chooses one of the business\'s categories', async (_label, user) => {
        const { a, writes, current } = businessApp();
        const res = await request(a).put(PUT).set('Authorization', tokenFor(user)).send({ vertical: 'RETAIL' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            success: true,
            vertical: 'RETAIL',
            source: 'merchant',
            options: { escrowProtectionAvailable: true, pausedByOwner: false },
        });
        expect(current().businessMeta).toEqual({ [META_KEY]: 'RETAIL' });
        // One statement merges the key and carries the category guard.
        expect(writes.sql).toHaveLength(1);
        expect(writes.sql[0].text).toMatch(/jsonb_build_object/);
        expect(writes.sql[0].text).toMatch(/"category"::text = .*ANY\("offeredCategories"::text\[\]\)/s);
        expect(writes.audits).toHaveLength(1);
        expect(writes.audits[0]).toEqual(expect.objectContaining({
            actorId: user.id, action: 'EXPERIENCE_VERTICAL_SET', targetType: 'BUSINESS_PROFILE', targetId: 'biz-A',
        }));
        expect(writes.audits[0].metadata).toEqual(expect.objectContaining({ vertical: 'RETAIL' }));
    });

    test('other businessMeta keys are kept', async () => {
        const { a, current } = businessApp({ stored: { ...RESTAURANT, businessMeta: { portalLook: { accent: '#112233' } } } });
        const res = await request(a).put(PUT).set('Authorization', tokenFor(OWNER)).send({ vertical: 'RETAIL' });
        expect(res.status).toBe(200);
        expect(current().businessMeta).toEqual({ portalLook: { accent: '#112233' }, [META_KEY]: 'RETAIL' });
    });

    test('null clears the choice and the store reads as its category again', async () => {
        const { a, writes, current } = businessApp({ stored: { ...RESTAURANT, businessMeta: { [META_KEY]: 'RETAIL', portalLook: { accent: '#112233' } } } });
        const res = await request(a).put(PUT).set('Authorization', tokenFor(OWNER)).send({ vertical: null });
        expect(res.status).toBe(200);
        expect(res.body).toEqual(expect.objectContaining({ vertical: 'FOOD_BEVERAGE', source: 'category' }));
        expect(current().businessMeta).toEqual({ portalLook: { accent: '#112233' } });
        expect(writes.audits[0].action).toBe('EXPERIENCE_VERTICAL_CLEARED');
    });

    test('clearing when nothing was ever stored is fine', async () => {
        const { a } = businessApp();
        const res = await request(a).put(PUT).set('Authorization', tokenFor(OWNER)).send({ vertical: null });
        expect(res.status).toBe(200);
        expect(res.body.source).toBe('category');
    });

    test('a category the business has not declared is refused, naming its categories', async () => {
        const { a, writes, current } = businessApp();
        const res = await request(a).put(PUT).set('Authorization', tokenFor(OWNER)).send({ vertical: 'HOSPITALITY' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('EXPERIENCE_VERTICAL_NOT_OFFERED');
        expect(res.body.message).toMatch(/FOOD_BEVERAGE, RETAIL/);
        expect(current().businessMeta).toBeNull();
        expect(writes.audits).toEqual([]);
    });

    test('a value that is not a category is refused before anything is written', async () => {
        const { a, writes } = businessApp();
        const res = await request(a).put(PUT).set('Authorization', tokenFor(OWNER)).send({ vertical: 'HOTEL' });
        expect(res.status).toBe(400);
        expect(writes.sql).toEqual([]);
    });

    test('businessMeta in a shape that cannot be merged into is 409, not overwritten', async () => {
        const { a, writes } = businessApp({ stored: { ...RESTAURANT, businessMeta: ['legacy'] }, rowCount: 0 });
        const res = await request(a).put(PUT).set('Authorization', tokenFor(OWNER)).send({ vertical: 'RETAIL' });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('BUSINESS_META_NOT_OBJECT');
        expect(writes.audits).toEqual([]);
    });

    test('staff without storefront.manage are refused, and nothing is written', async () => {
        const { a, writes } = businessApp();
        const res = await request(a).put(PUT).set('Authorization', tokenFor(CASHIER)).send({ vertical: 'RETAIL' });
        expect(res.status).toBe(403);
        expect(writes.sql).toEqual([]);
        expect(writes.audits).toEqual([]);
    });

    test('a user with no business is refused, and nothing is written', async () => {
        const { a, writes } = businessApp();
        const res = await request(a).put(PUT).set('Authorization', tokenFor(STRANGER)).send({ vertical: 'RETAIL' });
        expect(res.status).toBe(403);
        expect(writes.sql).toEqual([]);
    });

    test('no token is refused', async () => {
        const { a, writes } = businessApp();
        const res = await request(a).put(PUT).send({ vertical: 'RETAIL' });
        expect(res.status).toBe(401);
        expect(writes.sql).toEqual([]);
    });
});
