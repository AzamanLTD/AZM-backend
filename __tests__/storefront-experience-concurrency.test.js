// =============================================================================
// Experience settings are saved by compare-and-swap on the draft's updatedAt.
//
// GET /api/storefront/me/experience names the draft version its settings
// belong to (draftUpdatedAt); PUT takes it back as expectedUpdatedAt and
// answers the next one. A save made from an older version is a 409 and changes
// nothing. The real routes and services run here over a one-row Prisma
// stand-in that stamps updatedAt in whole milliseconds, as Prisma does.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const OWNER = 802;
const BIZ = 'biz-experience';
const PATH = '/api/storefront/me/experience';
const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;

function lab({ layoutJson, businessMeta = {} }) {
    let clock = Date.parse('2026-12-22T09:00:00.123Z');
    const business = { id: BIZ, userId: OWNER, category: 'FOOD_BEVERAGE', businessMeta };
    const state = { draft: { id: 'draft-1', themeId: 'theme-1', layoutJson, updatedAt: new Date(clock) }, locks: 0, writes: 0 };
    const write = (changes) => {
        clock += 1;
        state.writes += 1;
        state.draft = { ...state.draft, ...changes, updatedAt: new Date(clock) };
        return { ...state.draft };
    };
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: { findFirst: jest.fn(async () => business), findUnique: jest.fn(async () => business) },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        businessStorefrontLayout: {
            findUnique: jest.fn(async ({ where }) => (where.businessProfileId_status.status === 'DRAFT' && state.draft ? { ...state.draft } : null)),
            update: jest.fn(async ({ data }) => write(data)),
        },
        $queryRawUnsafe: jest.fn(async () => { state.locks += 1; return [{ locked: 1 }]; }),
    };
    // Transactions on one business run one after another, as the advisory lock makes them.
    let last = Promise.resolve();
    prisma.$transaction = jest.fn((fn) => { const run = last.then(() => fn(prisma)); last = run.catch(() => {}); return run; });
    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/storefront', require('../routes/storefrontExperienceRoutes'));
    app.use((err, req, res, next) => res.status(500).json({ success: false, message: 'Internal server error' }));
    return {
        state,
        write,
        get: () => request(app).get(PATH).set('Authorization', auth),
        put: (body) => request(app).put(PATH).set('Authorization', auth).send(body),
    };
}

const tiles = [{ id: 'tile_abcd' }];
const quick = { motion: { tempo: 'QUICK' } };
const relaxed = { motion: { tempo: 'RELAXED' } };

describe('Experience settings: one version, one save', () => {
    test('the version read is accepted once, to the millisecond, and the answer names the next', async () => {
        const { state, get, put } = lab({ layoutJson: { tiles, experience: quick } });
        const read = await get();
        expect(read.status).toBe(200);
        expect(read.body.data.draftUpdatedAt).toBe('2026-12-22T09:00:00.123Z');
        expect(state.writes).toBe(0);

        const first = await put({ ...relaxed, expectedUpdatedAt: read.body.data.draftUpdatedAt });
        expect(first.status).toBe(200);
        expect(first.body.data.motion.tempo).toBe('RELAXED');
        expect(first.body.data).not.toHaveProperty('expectedUpdatedAt');
        expect(first.body.draftUpdatedAt).toBe('2026-12-22T09:00:00.124Z');

        const next = await put({ ...quick, expectedUpdatedAt: first.body.draftUpdatedAt });
        expect(next.status).toBe(200);
        expect(state.draft.layoutJson.tiles).toEqual(tiles);
    });

    test('a matching version still cannot replace an older page document', async () => {
        const page = { schemaVersion: 2, pages: [{ name: 'Original page' }] };
        const { state, get, put } = lab({ layoutJson: { tiles, experience: page } });
        const { draftUpdatedAt } = (await get()).body.data;
        const response = await put({ ...quick, expectedUpdatedAt: draftUpdatedAt });
        expect(response.status).toBe(422);
        expect(response.body.code).toBe('STOREFRONT_LEGACY_PAGE_PRESENT');
        expect(state.writes).toBe(0);
        expect(state.draft.layoutJson.experience).toEqual(page);
    });

    test('of two saves made from the same version, the second is refused and changes nothing', async () => {
        const { state, get, put } = lab({ layoutJson: { tiles, experience: {} } });
        const { draftUpdatedAt } = (await get()).body.data;
        const answers = await Promise.all([
            put({ ...quick, expectedUpdatedAt: draftUpdatedAt }),
            put({ ...relaxed, expectedUpdatedAt: draftUpdatedAt }),
        ]);
        expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
        expect(answers.find((a) => a.status === 409).body.code).toBe('STOREFRONT_DRAFT_STALE');
        expect(state.writes).toBe(1);
        expect(state.draft.layoutJson.experience).toEqual(answers.find((a) => a.status === 200).body.data);
    });

    test('a draft published away is a conflict, never a new draft', async () => {
        const { state, get, put } = lab({ layoutJson: { tiles, experience: quick } });
        const { draftUpdatedAt } = (await get()).body.data;
        state.draft = null;
        const res = await put({ ...relaxed, expectedUpdatedAt: draftUpdatedAt });
        expect(res.status).toBe(409);
        expect(state.draft).toBeNull();
    });

    test('a save that names no version, or an unreadable one, is refused', async () => {
        const { state, put } = lab({ layoutJson: { tiles, experience: quick } });
        const missing = await put(relaxed);
        expect([missing.status, missing.body.code]).toEqual([428, 'EXPECTED_UPDATED_AT_REQUIRED']);
        for (const expectedUpdatedAt of ['yesterday', 1766394000123]) {
            const res = await put({ ...relaxed, expectedUpdatedAt });
            expect([res.status, res.body.code]).toEqual([400, 'INVALID_EXPECTED_UPDATED_AT']);
        }
        expect(state.writes).toBe(0);
    });
});

describe('a draft without Experience settings', () => {
    test('is given them on the first read, and names the version after that write', async () => {
        const { state, get, put } = lab({ layoutJson: { tiles }, businessMeta: { experienceBlueprint: quick } });
        const { blueprint, draftUpdatedAt } = (await get()).body.data;
        expect(blueprint.motion.tempo).toBe('QUICK');
        expect(state.draft.layoutJson).toEqual({ tiles, experience: blueprint });
        expect(draftUpdatedAt).toBe(state.draft.updatedAt.toISOString());
        expect((await put({ ...relaxed, expectedUpdatedAt: draftUpdatedAt })).status).toBe(200);
    });

    test('two first reads at once write them once and name the same version', async () => {
        const { state, get } = lab({ layoutJson: { tiles } });
        const [a, b] = await Promise.all([get(), get()]);
        expect(state.writes).toBe(1);
        expect(a.body.data.draftUpdatedAt).toBe(b.body.data.draftUpdatedAt);
    });

    test('the read and the first write share one lock, so a save cannot fall between them', async () => {
        const { state, get } = lab({ layoutJson: { tiles } });
        await get();
        expect(state.locks).toBe(1);
    });
});

test('the draft version is a plain DateTime: timestamp(3), whole milliseconds', () => {
    // A finer column would keep digits the ISO string cannot carry, and every save would be refused.
    const schema = fs.readFileSync(path.join(__dirname, '../prisma/schema.prisma'), 'utf8');
    const model = schema.match(/^model BusinessStorefrontLayout \{[\s\S]*?^\}/m)[0];
    expect(model).toMatch(/^\s*updatedAt\s+DateTime\s+@updatedAt\s*$/m);
});
