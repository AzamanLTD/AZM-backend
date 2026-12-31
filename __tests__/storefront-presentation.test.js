// =============================================================================
// blueprint.presentation: the storefront template a business chose.
//
// The real routes, draft lock, publish transaction and public render run over
// an in-memory store of layout rows. Only the stake check is stubbed.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../src/lib/redisConnection', () => ({ getRedis: () => null }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const storefrontService = require('../services/storefrontService');
const { publishStorefrontSafely } = require('../services/storefrontSafePublishService');
const { publishLayoutSafe } = require('../services/storefrontPublishSafeService');
const { invalidateCache, renderStorefront } = require('../services/storefrontRenderService');
const {
    PRESENTATION_TEMPLATES,
    normalizeExperienceBlueprint,
    defaultsForCategory,
    saveExperienceBlueprint,
} = require('../services/experienceBlueprintService');

const OWNER = 803;
const BIZ = 'biz-presentation';
const PATH = '/api/storefront/me/experience';
const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const copy = (value) => JSON.parse(JSON.stringify(value));

const look = (changes = {}) => ({
    version: 1,
    template: 'lookbook',
    palette: 'clay',
    heading: 'New this week',
    selection: ['0b0f7a52-52a0-4c1c-9f0e-0d7f0f1f0a11', 'prod_2'],
    media: 'portrait',
    density: 'airy',
    showDescription: true,
    ...changes,
});

const EXPECTED_TEMPLATES = {
    RETAIL: ['lookbook', 'drop', 'aisles', 'catalogue', 'spotlight', 'boutique'],
    FOOD_BEVERAGE: ['dishbook', 'counter', 'tasting', 'combos', 'cafe', 'market'],
    HOSPITALITY: ['tower', 'villas', 'retreat'],
    LOGISTICS: ['departures', 'route', 'fleet'],
    FUEL: ['station', 'services', 'finder', 'pump_board', 'pump_ticket'],
};

function lab({ category = 'RETAIL', experience = {} } = {}) {
    let clock = Date.parse('2026-12-22T09:00:00.123Z');
    const theme = { id: 'theme-1', key: 'classic_light', name: 'Classic', tokenSet: {}, typography: {}, borderRadius: 8, spacingScale: 1 };
    const business = { id: BIZ, userId: OWNER, category, businessName: 'Test store', businessMeta: {}, storefrontDisabled: false, isSuspended: false };
    const rows = new Map();
    const versions = [];
    const state = { writes: 0, rows, versions };
    const put = (status, data) => {
        clock += 1;
        const row = { ...rows.get(status), ...copy(data), status, updatedAt: new Date(clock) };
        rows.set(status, row);
        return row;
    };
    put('DRAFT', { id: 'draft-1', businessProfileId: BIZ, themeId: theme.id, layoutJson: { tiles: [], experience } });
    const byId = (id) => [...rows.values()].find((row) => row.id === id);
    const out = (row) => (row ? { ...row, layoutJson: copy(row.layoutJson), theme } : null);
    const prisma = {
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessProfile: { findFirst: jest.fn(async () => business), findUnique: jest.fn(async () => business) },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        businessStorefrontLayout: {
            findUnique: jest.fn(async ({ where }) => out(where.id ? byId(where.id) : rows.get(where.businessProfileId_status.status))),
            update: jest.fn(async ({ where, data }) => { state.writes += 1; return out(put(byId(where.id).status, data)); }),
            updateMany: jest.fn(async ({ where, data }) => {
                const row = byId(where.id);
                if (!row || row.updatedAt.getTime() !== where.updatedAt.getTime()) return { count: 0 };
                put(row.status, data);
                return { count: 1 };
            }),
            create: jest.fn(async ({ data }) => out(put(data.status, { id: `${data.status}-${clock}`, ...data }))),
            delete: jest.fn(async ({ where }) => { rows.delete(byId(where.id).status); }),
        },
        businessStorefrontLayoutVersion: {
            aggregate: jest.fn(async () => ({ _max: { version: versions.length || null } })),
            findFirst: jest.fn(async () => versions[versions.length - 1] || null),
            create: jest.fn(async ({ data }) => { versions.push(copy(data)); return data; }),
        },
        businessStorefrontWidgetCatalog: { findMany: jest.fn(async () => []) },
        storefrontAnalyticsEvent: { create: jest.fn(async () => ({})) },
        azmStake: { findMany: jest.fn(async () => []) },
        $queryRawUnsafe: jest.fn(async () => [{ locked: 1 }]),
    };
    prisma.$transaction = jest.fn((fn) => fn(prisma));

    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    app.use('/api/storefront', require('../routes/storefrontExperienceRoutes'));
    app.use('/api/storefront', require('../routes/storefrontRoutes'));
    app.use((err, req, res, next) => res.status(500).json({ success: false, message: err.message }));
    const version = () => rows.get('DRAFT').updatedAt.toISOString();
    return {
        prisma,
        state,
        business,
        get: () => request(app).get(PATH).set('Authorization', auth),
        save: (body) => request(app).put(PATH).set('Authorization', auth).send({ expectedUpdatedAt: version(), ...body }),
        publish: () => publishStorefrontSafely(prisma, BIZ, OWNER, version()),
        publishFromStudio: (path = 'publish') => request(app).post(`/api/storefront/me/${path}`)
            .set('Authorization', auth).send({ expectedUpdatedAt: version() }),
        publicRender: () => request(app).get(`/api/storefront/${BIZ}/render`),
        publicRead: () => request(app).get(`/api/storefront/${BIZ}/experience`),
        stored: () => rows.get('DRAFT').layoutJson.experience,
    };
}

beforeEach(async () => {
    jest.restoreAllMocks();
    jest.spyOn(storefrontService, 'validateNitroEligibility')
        .mockResolvedValue({ eligible: true, violations: [], tier: 'FREE', stakedBalance: 0 });
    await invalidateCache(BIZ);
});

describe('templates belong to the real business categories', () => {
    test('the catalogue is exactly the agreed one', () => {
        expect(PRESENTATION_TEMPLATES).toEqual(EXPECTED_TEMPLATES);
    });

    test.each(Object.entries(EXPECTED_TEMPLATES))('%s saves its own templates and refuses every other', async (category, own) => {
        const { save } = lab({ category });
        for (const template of Object.values(EXPECTED_TEMPLATES).flat()) {
            const res = await save({ presentation: look({ template }) });
            expect([template, res.status]).toEqual([template, own.includes(template) ? 200 : 400]);
        }
    });

    test('a category outside the five verticals has no templates', async () => {
        const { save } = lab({ category: 'TECHNOLOGY' });
        const res = await save({ presentation: look() });
        expect([res.status, res.body.code]).toEqual([400, 'INVALID_PRESENTATION']);
        expect((await save({ motion: { tempo: 'QUICK' } })).status).toBe(200);
    });
});

describe('a save', () => {
    test('stores and returns the exact shape', async () => {
        const { get, save, stored } = lab();
        const res = await save({ presentation: look() });
        expect(res.status).toBe(200);
        expect(res.body.data.presentation).toEqual(look());
        expect(stored().presentation).toEqual(look());
        expect((await get()).body.data.blueprint.presentation).toEqual(look());
    });

    test('accepts the limits: empty and 60-character headings, no and 12 products', async () => {
        const { save } = lab();
        const twelve = Array.from({ length: 12 }, (_, i) => `p${i}`);
        for (const changes of [{ heading: '' }, { heading: 'x'.repeat(60) }, { heading: 'Ɛyɛ dɛ 👩🏾‍🍳' }, { selection: [] }, { selection: twelve }]) {
            const res = await save({ presentation: look(changes) });
            expect([res.status, res.body.data?.presentation]).toEqual([200, look(changes)]);
        }
    });

    const without = (field) => { const value = look(); delete value[field]; return value; };
    test.each([
        ...Object.keys(look()).map((field) => [`no ${field}`, without(field)]),
        ['an array', []],
        ['a string', JSON.stringify(look())],
        ['false', false],
        ['an empty object', {}],
        ['an extra field', { ...look(), price: 1 }],
        ['an action', { ...look(), action: { type: 'OPEN_URL', url: 'https://example.com' } }],
        ['another version', look({ version: 2 })],
        ['a text version', look({ version: '1' })],
        ['an unknown template', look({ template: 'custom' })],
        ['an inherited name as template', look({ template: 'constructor' })],
        ['a colour as palette', look({ palette: '#ff0000' })],
        ['a 61-character heading', look({ heading: 'x'.repeat(61) })],
        ['a heading that is not text', look({ heading: null })],
        ['a heading with a line break', look({ heading: 'a\nb' })],
        ['a heading with a null character', look({ heading: 'a\u0000b' })],
        ['a heading with a direction override', look({ heading: 'a\u202Eb' })],
        ['13 products', look({ selection: Array.from({ length: 13 }, (_, i) => `p${i}`) })],
        ['a product twice', look({ selection: ['p1', 'p1'] })],
        ['a product that is an object', look({ selection: [{ id: 'p1', price: 1 }] })],
        ['a number as product', look({ selection: [1] })],
        ['an unsafe product ID', look({ selection: ['../p1'] })],
        ['__proto__ as product ID', look({ selection: ['__proto__'] })],
        ['an empty product ID', look({ selection: [''] })],
        ['a product ID of 65 characters', look({ selection: ['p'.repeat(65)] })],
        ['a selection that is not a list', look({ selection: 'p1' })],
        ['unknown media', look({ media: 'video' })],
        ['unknown density', look({ density: 'cosy' })],
        ['a text showDescription', look({ showDescription: 'true' })],
    ])('refuses %s and changes nothing', async (_name, presentation) => {
        const before = { presentation: look({ template: 'drop' }) };
        const { save, state, stored } = lab({ experience: before });
        const res = await save({ motion: { tempo: 'QUICK' }, presentation });
        expect([res.status, res.body.code]).toEqual([400, 'INVALID_PRESENTATION']);
        expect(state.writes).toBe(0);
        expect(stored()).toEqual(before);
    });

    test('a heading with half a surrogate pair is refused, as jsonb would refuse it', async () => {
        const { save, state } = lab();
        const res = await save({ presentation: look({ heading: 'a\uD83D' }) });
        expect(res.status).toBe(400);
        expect(state.writes).toBe(0);
    });

    test('from an older client keeps the stored presentation', async () => {
        const { save, stored } = lab({ experience: { presentation: look() } });
        const res = await save({ motion: { tempo: 'QUICK' } });
        expect(res.status).toBe(200);
        expect(res.body.data.presentation).toEqual(look());
        expect(stored().motion.tempo).toBe('QUICK');
        expect(stored().presentation).toEqual(look());
    });

    test('with null clears it, and a later save without it does not bring it back', async () => {
        const { save, stored } = lab({ experience: { presentation: look() } });
        const res = await save({ presentation: null });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('presentation');
        expect(stored()).not.toHaveProperty('presentation');
        await save({ motion: { tempo: 'QUICK' } });
        expect(stored()).not.toHaveProperty('presentation');
    });

    test('from an old version is a conflict and keeps the newer presentation', async () => {
        const { get, save, stored } = lab();
        const { draftUpdatedAt } = (await get()).body.data;
        await save({ presentation: look() });
        const res = await save({ expectedUpdatedAt: draftUpdatedAt, presentation: null });
        expect(res.status).toBe(409);
        expect(stored().presentation).toEqual(look());
    });

    test('a change that lands between reading the stored settings and the lock is a conflict', async () => {
        const { prisma, save, stored } = lab({ experience: { presentation: look() } });
        const newer = look({ template: 'boutique' });
        prisma.$transaction.mockImplementationOnce(async (fn) => {
            await prisma.businessStorefrontLayout.update({ where: { id: 'draft-1' }, data: { layoutJson: { tiles: [], experience: { presentation: newer } } } });
            return fn(prisma);
        });
        expect((await save({ motion: { tempo: 'QUICK' } })).status).toBe(409);
        expect(stored().presentation).toEqual(newer);
    });
});

describe('stores without a usable presentation', () => {
    test('an old store has no presentation key anywhere', async () => {
        const { get, save, publish, publicRead } = lab();
        const read = await get();
        expect(read.body.data.blueprint).not.toHaveProperty('presentation');
        expect(read.body.data.defaults).not.toHaveProperty('presentation');
        expect((await save({ motion: { tempo: 'QUICK' } })).body.data).not.toHaveProperty('presentation');
        await publish();
        expect((await publicRead()).body.data).not.toHaveProperty('presentation');
        for (const category of Object.keys(EXPECTED_TEMPLATES)) {
            expect(normalizeExperienceBlueprint({}, category)).toEqual(defaultsForCategory(category));
        }
    });

    test.each([
        ['another vertical', look({ template: 'dishbook' })],
        ['an extra field', { ...look(), html: '<b>x</b>' }],
        ['a missing field', { version: 1, template: 'lookbook' }],
        ['not an object', 'lookbook'],
    ])('a stored one that is invalid (%s) is left out of the editor and public reads', async (_name, presentation) => {
        const { get, publish, publicRead } = lab({ experience: { motion: { tempo: 'QUICK' }, presentation } });
        const { blueprint } = (await get()).body.data;
        expect(blueprint).not.toHaveProperty('presentation');
        expect(blueprint.motion.tempo).toBe('QUICK');
        await publish();
        const read = await publicRead();
        expect(read.status).toBe(200);
        expect(read.body.data).not.toHaveProperty('presentation');
        expect(read.body.data.motion.tempo).toBe('QUICK');
    });
});

describe('publish and public render', () => {
    test('customers see the presentation only once it is published, and the reopened draft keeps it', async () => {
        const { state, get, save, publish, publicRead } = lab();
        await save({ presentation: look() });
        expect((await publicRead()).status).toBe(404);
        await publish();
        expect(state.versions[0].layoutJson.experience.presentation).toEqual(look());
        expect((await publicRead()).body.data.presentation).toEqual(look());

        // The publish removed the draft; the editor reopens the published look.
        expect((await get()).body.data.blueprint.presentation).toEqual(look());

        const next = look({ template: 'spotlight', selection: [] });
        await save({ presentation: next });
        expect((await publicRead()).body.data.presentation).toEqual(look());
        await publish();
        await invalidateCache(BIZ); // as the publish route does
        expect((await publicRead()).body.data.presentation).toEqual(next);

        await get();
        await save({ presentation: null });
        await publish();
        await invalidateCache(BIZ);
        expect((await publicRead()).body.data).not.toHaveProperty('presentation');
    });
});

test('saveExperienceBlueprint follows the same rules for the business profile copy', async () => {
    const row = { id: BIZ, category: 'RETAIL', businessMeta: { other: 1, experienceBlueprint: { presentation: look() } } };
    const tx = {
        $queryRaw: jest.fn(async () => [row]),
        businessProfile: { update: jest.fn(async ({ data }) => Object.assign(row, data)) },
    };
    const prisma = { $transaction: (fn) => fn(tx) };
    expect((await saveExperienceBlueprint(prisma, BIZ, {})).presentation).toEqual(look());
    await expect(saveExperienceBlueprint(prisma, BIZ, { presentation: look({ media: 'video' }) }))
        .rejects.toMatchObject({ code: 'INVALID_PRESENTATION', statusCode: 400 });
    expect(await saveExperienceBlueprint(prisma, BIZ, { presentation: null })).not.toHaveProperty('presentation');
    expect(row.businessMeta.other).toBe(1);
});

// =============================================================================
// blueprint.styling: how the chosen template is drawn. Beside presentation,
// never inside it.
// =============================================================================
const style = (changes = {}) => ({
    version: 1, price: 'below', heading: 'editorial', label: 'category', photo: 'soft', ...changes,
});
const PRICE_ON_PHOTO = ['lookbook', 'drop', 'spotlight', 'boutique', 'dishbook', 'cafe'];
const NO_PHOTOS = ['tasting', 'departures', 'route', 'station', 'services', 'finder', 'pump_board', 'pump_ticket'];

describe('styling: a save', () => {
    test('stores and returns the exact shape beside presentation, which stays as it was', async () => {
        const { get, save, stored } = lab();
        const res = await save({ presentation: look(), styling: style() });
        expect(res.status).toBe(200);
        for (const blueprint of [res.body.data, stored(), (await get()).body.data.blueprint]) {
            expect(blueprint.styling).toEqual(style());
            expect(blueprint.presentation).toEqual(look());
        }
    });

    test.each(Object.entries(EXPECTED_TEMPLATES))('%s templates take exactly the prices and photos they can draw', async (category, templates) => {
        const { save } = lab({ category });
        for (const template of templates) {
            for (const price of ['aligned', 'below', 'tag', 'overlay']) {
                for (const photo of ['original', 'soft', 'whole', 'hidden']) {
                    const onPhoto = price === 'tag' || price === 'overlay';
                    const allowed = !(photo === 'whole' && (category !== 'RETAIL' || onPhoto))
                        && !(onPhoto && (photo === 'hidden' || !PRICE_ON_PHOTO.includes(template)))
                        && !(NO_PHOTOS.includes(template) && photo !== 'original');
                    const res = await save({ presentation: look({ template }), styling: style({ price, photo }) });
                    expect([template, price, photo, res.status]).toEqual([template, price, photo, allowed ? 200 : 400]);
                }
            }
        }
    });

    test('every heading and label is accepted', async () => {
        const { save } = lab();
        for (const heading of ['editorial', 'clean', 'bold']) {
            for (const label of ['plain', 'category', 'numbered']) {
                const res = await save({ presentation: look(), styling: style({ heading, label }) });
                expect([res.status, res.body.data?.styling]).toEqual([200, style({ heading, label })]);
            }
        }
    });

    const without = (field) => { const value = style(); delete value[field]; return value; };
    const malformed = [
        ...Object.keys(style()).map((field) => [`no ${field}`, without(field)]),
        ['an array', []],
        ['a string', JSON.stringify(style())],
        ['false', false],
        ['an empty object', {}],
        ['an extra field', { ...style(), css: 'color:red' }],
        ['another version', style({ version: 2 })],
        ['a text version', style({ version: '1' })],
        ['an unknown price', style({ price: 'above' })],
        ['an unknown heading', style({ heading: 'serif' })],
        ['an unknown label', style({ label: 'constructor' })],
        ['an unknown photo', style({ photo: 'blur' })],
        ['a list as photo', style({ photo: ['soft'] })],
        ['a tag on a hidden photo', style({ price: 'tag', photo: 'hidden' })],
    ];
    test.each(malformed)('refuses %s and changes nothing', async (_name, styling) => {
        const before = { presentation: look(), styling: style() };
        const { save, state, stored } = lab({ experience: before });
        // With a template, with the stored one, and while clearing the template.
        for (const presentation of [look({ template: 'drop' }), undefined, null]) {
            const res = await save({ motion: { tempo: 'QUICK' }, presentation, styling });
            expect([res.status, res.body.code]).toEqual([400, 'INVALID_STYLING']);
        }
        expect(state.writes).toBe(0);
        expect(stored()).toEqual(before);
    });

    test('styling inside presentation is still refused', async () => {
        const { save, state } = lab();
        const res = await save({ presentation: { ...look(), styling: style() } });
        expect([res.status, res.body.code]).toEqual([400, 'INVALID_PRESENTATION']);
        expect(state.writes).toBe(0);
    });

    test('styling alone is checked against the stored template', async () => {
        const { save, stored } = lab({ experience: { presentation: look({ template: 'aisles' }) } });
        expect((await save({ styling: style({ price: 'tag' }) })).body.code).toBe('INVALID_STYLING');
        expect((await save({ styling: style() })).status).toBe(200);
        expect(stored().styling).toEqual(style());
        expect(stored().presentation.template).toBe('aisles');
    });

    test('null clears styling only, and a later save without it does not bring it back', async () => {
        const { save, stored } = lab({ experience: { presentation: look(), styling: style() } });
        const res = await save({ styling: null });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('styling');
        await save({ motion: { tempo: 'QUICK' } });
        expect(stored()).not.toHaveProperty('styling');
        expect(stored().presentation).toEqual(look());
    });

    test('no presentation removes styling, sent or stored', async () => {
        const cleared = lab({ experience: { presentation: look(), styling: style() } });
        expect((await cleared.save({ presentation: null })).body.data).not.toHaveProperty('styling');
        expect(cleared.stored()).not.toHaveProperty('styling');
        await cleared.save({ presentation: look() });
        expect(cleared.stored()).not.toHaveProperty('styling');

        const none = lab();
        const res = await none.save({ styling: style() });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('styling');
        expect(none.stored()).not.toHaveProperty('styling');
    });
});

describe('styling: clients made before it', () => {
    test('one that knows neither key keeps both', async () => {
        const { save, stored } = lab({ experience: { presentation: look(), styling: style() } });
        expect((await save({ motion: { tempo: 'QUICK' } })).status).toBe(200);
        expect(stored()).toMatchObject({ presentation: look(), styling: style(), motion: { tempo: 'QUICK' } });
    });

    test('one that knows only presentation keeps styling the new template can use, and loses one it cannot', async () => {
        const styling = style({ price: 'overlay' });
        const { save, stored } = lab({ experience: { presentation: look(), styling } });
        expect((await save({ presentation: look({ template: 'boutique' }) })).status).toBe(200);
        expect(stored().styling).toEqual(styling);
        const res = await save({ presentation: look({ template: 'aisles' }) });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('styling');
        expect(stored()).not.toHaveProperty('styling');
        expect(stored().presentation.template).toBe('aisles');
    });

    test('a store that never chose styling has no styling key anywhere', async () => {
        const { get, save, publish, publicRead } = lab({ experience: { presentation: look() } });
        const read = (await get()).body.data;
        expect(read.blueprint).not.toHaveProperty('styling');
        expect(read.defaults).not.toHaveProperty('styling');
        expect((await save({ motion: { tempo: 'QUICK' } })).body.data).not.toHaveProperty('styling');
        await publish();
        const { data } = (await publicRead()).body;
        expect(data).not.toHaveProperty('styling');
        expect(data.presentation).toEqual(look());
    });
});

describe('styling: public reads', () => {
    test.each([
        ['an extra field', look(), { ...style(), html: '<b>x</b>' }],
        ['a missing field', look(), { version: 1, price: 'tag' }],
        ['not an object', look(), 'bold'],
        ['another version', look(), style({ version: 2 })],
        ['a price the template cannot draw', look({ template: 'catalogue' }), style({ price: 'tag' })],
        ['no presentation', undefined, style()],
    ])('a stored one that is invalid (%s) is left out of the editor and public reads', async (_name, presentation, styling) => {
        const { get, publish, publicRead } = lab({ experience: { motion: { tempo: 'QUICK' }, presentation, styling } });
        const { blueprint } = (await get()).body.data;
        await publish();
        const read = await publicRead();
        expect(read.status).toBe(200);
        for (const data of [blueprint, read.body.data]) {
            expect(data).not.toHaveProperty('styling');
            expect(data.presentation).toEqual(presentation);
            expect(data.motion.tempo).toBe('QUICK');
        }
    });

    test('customers see styling only once published, and the reopened draft keeps it', async () => {
        const { prisma, state, get, save, publish, publicRead } = lab();
        await save({ presentation: look(), styling: style() });
        expect((await publicRead()).status).toBe(404);
        await publish();
        expect(state.versions[0].layoutJson.experience.styling).toEqual(style());
        expect((await publicRead()).body.data.styling).toEqual(style());
        expect((await renderStorefront(prisma, BIZ)).experience.styling).toEqual(style());

        // The publish removed the draft; the editor reopens the published one.
        expect((await get()).body.data.blueprint.styling).toEqual(style());

        const next = style({ price: 'tag', heading: 'bold' });
        await save({ styling: next });
        expect((await publicRead()).body.data.styling).toEqual(style());
        await publish();
        await invalidateCache(BIZ); // as the publish route does
        expect((await publicRead()).body.data.styling).toEqual(next);

        await get();
        await save({ styling: null });
        await publish();
        await invalidateCache(BIZ);
        const { data } = (await publicRead()).body;
        expect(data).not.toHaveProperty('styling');
        expect(data.presentation).toEqual(look());
    });
});

test('styling follows the same rules for the business profile copy', async () => {
    const row = { id: BIZ, category: 'RETAIL', businessMeta: { experienceBlueprint: { presentation: look(), styling: style() } } };
    const tx = {
        $queryRaw: jest.fn(async () => [row]),
        businessProfile: { update: jest.fn(async ({ data }) => Object.assign(row, data)) },
    };
    const prisma = { $transaction: (fn) => fn(tx) };
    expect((await saveExperienceBlueprint(prisma, BIZ, {})).styling).toEqual(style());
    await expect(saveExperienceBlueprint(prisma, BIZ, { styling: style({ photo: 'blur' }) }))
        .rejects.toMatchObject({ code: 'INVALID_STYLING', statusCode: 400 });
    expect(await saveExperienceBlueprint(prisma, BIZ, { styling: null })).not.toHaveProperty('styling');
});


test('Fuel can switch pump journeys without changing the current public flow before publication', async () => {
    const { get, save, publish, publicRead } = lab({ category: 'FUEL' });
    const board = look({ template: 'pump_board', selection: [], heading: '' });
    const ticket = { ...board, template: 'pump_ticket' };
    expect((await save({ presentation: board })).status).toBe(200);
    await publish();
    await invalidateCache(BIZ);
    expect((await publicRead()).body.data.presentation).toEqual(board);
    expect((await get()).body.data.blueprint.presentation).toEqual(board);
    expect((await save({ presentation: ticket })).status).toBe(200);
    expect((await publicRead()).body.data.presentation).toEqual(board);
    await publish();
    await invalidateCache(BIZ);
    expect((await publicRead()).body.data.presentation).toEqual(ticket);
    expect((await get()).body.data.blueprint.presentation).toEqual(ticket);
});

// =============================================================================
// blueprint.components: the parts the storefront is built from. Beside
// presentation and styling, for Shop and Eat only.
// =============================================================================
const parts = (changes = {}) => ({
    version: 1,
    header: 'centered',
    banner: 'panorama',
    edge: 'wave',
    body: 'cream',
    type: 'editorial',
    categories: 'photos',
    icons: 'colour',
    cards: 'grid',
    action: 'pill',
    ...changes,
});
const PART_OPTIONS = {
    header: ['compact', 'centered', 'split'],
    banner: ['none', 'panorama', 'poster', 'collage'],
    edge: ['straight', 'round', 'wave'],
    body: ['paper', 'cream', 'midnight'],
    type: ['modern', 'editorial', 'bold'],
    categories: ['chips', 'photos', 'tiles'],
    icons: ['outline', 'solid', 'colour'],
    cards: ['rows', 'grid', 'shelf'],
    action: ['circle', 'pill', 'bar'],
};
const full = (changes = {}) => ({ presentation: look(), styling: style(), components: parts(), ...changes });

describe('components: a save', () => {
    test('stores and returns the exact shape beside presentation and styling, which stay as they were', async () => {
        const { get, save, stored } = lab();
        const res = await save(full());
        expect(res.status).toBe(200);
        for (const blueprint of [res.body.data, stored(), (await get()).body.data.blueprint]) {
            expect(blueprint).toMatchObject(full());
            expect(blueprint.components).toEqual(parts());
        }
    });

    test.each(['RETAIL', 'FOOD_BEVERAGE'])('%s takes every choice with every template', async (category) => {
        const { save } = lab({ category });
        for (const template of EXPECTED_TEMPLATES[category]) {
            for (const [field, values] of Object.entries(PART_OPTIONS)) {
                for (const value of values) {
                    const components = parts({ [field]: value });
                    const res = await save({ presentation: look({ template }), components });
                    expect([template, field, res.status, res.body.data?.components]).toEqual([template, field, 200, components]);
                }
            }
        }
    });

    test.each(['HOSPITALITY', 'LOGISTICS', 'FUEL', 'TECHNOLOGY'])('%s has no components: sent ones are refused, null and none are fine', async (category) => {
        const { save, state } = lab({ category });
        const template = EXPECTED_TEMPLATES[category]?.[0];
        const presentation = template ? look({ template }) : undefined;
        const res = await save({ presentation, components: parts() });
        expect([res.status, res.body.code]).toEqual([400, 'INVALID_COMPONENTS']);
        expect(state.writes).toBe(0);
        for (const components of [null, undefined]) {
            const saved = await save({ presentation, components });
            expect(saved.status).toBe(200);
            expect(saved.body.data).not.toHaveProperty('components');
        }
    });

    const without = (field) => { const value = parts(); delete value[field]; return value; };
    test.each([
        ...Object.keys(parts()).map((field) => [`no ${field}`, without(field)]),
        ...Object.keys(PART_OPTIONS).map((field) => [`an unknown ${field}`, parts({ [field]: 'constructor' })]),
        ['an array', []],
        ['a string', JSON.stringify(parts())],
        ['false', false],
        ['an empty object', {}],
        ['an extra field', { ...parts(), css: 'color:red' }],
        ['another version', parts({ version: 2 })],
        ['a text version', parts({ version: '1' })],
        ['a list as banner', parts({ banner: ['poster'] })],
        ['null as cards', parts({ cards: null })],
        ['another spelling of colour', parts({ icons: 'color' })],
    ])('refuses %s and changes nothing', async (_name, components) => {
        const before = full();
        const { save, state, stored } = lab({ experience: before });
        // With a template, with the stored one, and while clearing the template.
        for (const presentation of [look({ template: 'drop' }), undefined, null]) {
            const res = await save({ motion: { tempo: 'QUICK' }, presentation, components });
            expect([res.status, res.body.code]).toEqual([400, 'INVALID_COMPONENTS']);
        }
        expect(state.writes).toBe(0);
        expect(stored()).toEqual(before);
    });

    test('components inside presentation or styling are refused', async () => {
        const { save, state } = lab();
        expect((await save({ presentation: { ...look(), components: parts() } })).body.code).toBe('INVALID_PRESENTATION');
        expect((await save({ presentation: look(), styling: { ...style(), components: parts() } })).body.code).toBe('INVALID_STYLING');
        expect(state.writes).toBe(0);
    });

    test('null clears components only, and a later save without them does not bring them back', async () => {
        const { save, stored } = lab({ experience: full() });
        const res = await save({ components: null });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('components');
        await save({ motion: { tempo: 'QUICK' } });
        expect(stored()).not.toHaveProperty('components');
        expect(stored()).toMatchObject({ presentation: look(), styling: style() });
    });

    test('clearing styling keeps components', async () => {
        const { save, stored } = lab({ experience: full() });
        expect((await save({ styling: null })).status).toBe(200);
        expect(stored()).not.toHaveProperty('styling');
        expect(stored().components).toEqual(parts());
    });

    test('no presentation removes components, sent or stored', async () => {
        const cleared = lab({ experience: full() });
        expect((await cleared.save({ presentation: null })).body.data).not.toHaveProperty('components');
        await cleared.save({ presentation: look() });
        expect(cleared.stored()).not.toHaveProperty('components');

        const none = lab();
        const res = await none.save({ components: parts() });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('components');
        expect(none.stored()).not.toHaveProperty('components');
    });
});

describe('components: clients made before them', () => {
    test.each([
        ['none of the keys', {}],
        ['only presentation', { presentation: look({ template: 'aisles' }) }],
        ['presentation and styling', { presentation: look({ template: 'boutique' }), styling: style({ price: 'tag' }) }],
    ])('one that sends %s keeps the stored components', async (_name, body) => {
        const { save, stored } = lab({ experience: full() });
        const res = await save({ motion: { tempo: 'QUICK' }, ...body });
        expect(res.status).toBe(200);
        expect(res.body.data.components).toEqual(parts());
        expect(stored()).toMatchObject({ ...body, components: parts(), motion: { tempo: 'QUICK' } });
    });

    test('a store that never chose components has no components key anywhere', async () => {
        const { get, save, publish, publicRead } = lab({ experience: { presentation: look(), styling: style() } });
        const read = (await get()).body.data;
        expect(read.blueprint).not.toHaveProperty('components');
        expect(read.defaults).not.toHaveProperty('components');
        expect((await save({ motion: { tempo: 'QUICK' } })).body.data).not.toHaveProperty('components');
        await publish();
        const { data } = (await publicRead()).body;
        expect(data).not.toHaveProperty('components');
        expect(data).toMatchObject({ presentation: look(), styling: style() });
    });
});

describe('components: a business that changes category', () => {
    test('to one without components: they are not read, and the next save drops them', async () => {
        const { business, get, save, stored } = lab({ experience: full() });
        business.category = 'HOSPITALITY';
        expect((await get()).body.data.blueprint).not.toHaveProperty('components');
        const res = await save({ presentation: look({ template: 'tower' }) });
        expect(res.status).toBe(200);
        expect(res.body.data).not.toHaveProperty('components');
        expect(stored()).not.toHaveProperty('components');
        business.category = 'RETAIL';
        expect((await save({ presentation: look() })).body.data).not.toHaveProperty('components');
    });

    test('from Shop to Eat: hidden until an Eat template is chosen, then kept, as styling is', async () => {
        const { business, get, save, stored } = lab({ experience: full() });
        business.category = 'FOOD_BEVERAGE';
        const { blueprint } = (await get()).body.data;
        for (const key of ['presentation', 'styling', 'components']) expect(blueprint).not.toHaveProperty(key);
        expect((await save({ presentation: look({ template: 'dishbook' }) })).status).toBe(200);
        expect(stored()).toMatchObject({ styling: style(), components: parts() });
    });

    test('from Shop to Eat: a save that chooses no Eat template drops them', async () => {
        const { business, save, stored } = lab({ experience: full() });
        business.category = 'FOOD_BEVERAGE';
        expect((await save({ motion: { tempo: 'QUICK' } })).status).toBe(200);
        for (const key of ['presentation', 'styling', 'components']) expect(stored()).not.toHaveProperty(key);
    });

    test('customers stop seeing published components once the category has none', async () => {
        const { business, save, publish, publicRead } = lab();
        await save(full());
        await publish();
        expect((await publicRead()).body.data.components).toEqual(parts());
        business.category = 'LOGISTICS';
        await invalidateCache(BIZ);
        const read = await publicRead();
        expect(read.status).toBe(200);
        expect(read.body.data).not.toHaveProperty('components');
    });
});

describe('components: public reads', () => {
    test.each([
        ['an extra field', look(), { ...parts(), html: '<b>x</b>' }],
        ['a missing field', look(), { version: 1, header: 'split' }],
        ['not an object', look(), 'bold'],
        ['another version', look(), parts({ version: 2 })],
        ['an unknown choice', look(), parts({ cards: 'masonry' })],
        ['no presentation', undefined, parts()],
    ])('stored ones that are invalid (%s) are left out of the editor and public reads', async (_name, presentation, components) => {
        const { get, publish, publicRead } = lab({ experience: { motion: { tempo: 'QUICK' }, presentation, components } });
        const { blueprint } = (await get()).body.data;
        await publish();
        const read = await publicRead();
        expect(read.status).toBe(200);
        for (const data of [blueprint, read.body.data]) {
            expect(data).not.toHaveProperty('components');
            expect(data.presentation).toEqual(presentation);
            expect(data.motion.tempo).toBe('QUICK');
        }
    });

    test('customers see components only once published, and the reopened draft keeps them', async () => {
        const { prisma, state, get, save, publish, publicRead } = lab();
        await save(full());
        expect((await publicRead()).status).toBe(404);
        await publish();
        expect(state.versions[0].layoutJson.experience.components).toEqual(parts());
        expect((await publicRead()).body.data.components).toEqual(parts());
        expect((await renderStorefront(prisma, BIZ)).experience.components).toEqual(parts());

        // The publish removed the draft; the editor reopens the published one.
        expect((await get()).body.data.blueprint).toMatchObject(full());

        const next = parts({ banner: 'collage', body: 'midnight' });
        await save({ components: next });
        expect((await publicRead()).body.data.components).toEqual(parts());
        await publish();
        await invalidateCache(BIZ); // as the publish route does
        expect((await publicRead()).body.data.components).toEqual(next);

        await get();
        await save({ components: null });
        await publish();
        await invalidateCache(BIZ);
        const { data } = (await publicRead()).body;
        expect(data).not.toHaveProperty('components');
        expect(data).toMatchObject({ presentation: look(), styling: style() });
    });
});

test('components follow the same rules for the business profile copy', async () => {
    const row = { id: BIZ, category: 'RETAIL', businessMeta: { experienceBlueprint: full() } };
    const tx = {
        $queryRaw: jest.fn(async () => [row]),
        businessProfile: { update: jest.fn(async ({ data }) => Object.assign(row, data)) },
    };
    const prisma = { $transaction: (fn) => fn(tx) };
    expect((await saveExperienceBlueprint(prisma, BIZ, {})).components).toEqual(parts());
    await expect(saveExperienceBlueprint(prisma, BIZ, { components: parts({ edge: 'zigzag' }) }))
        .rejects.toMatchObject({ code: 'INVALID_COMPONENTS', statusCode: 400 });
    expect(await saveExperienceBlueprint(prisma, BIZ, { components: null })).not.toHaveProperty('components');
});

describe('Ordered storefront sections', () => {
    const sections = {
    'version': 1,
    'flow': 'wrap',
    'price': 'ticket',
    'paper': '#fff9ed',
    'accent': '#d1f85c',
    'blocks': [
        {
            'kind': 'categories',
            'id': 'categories'
        },
        {
            'kind': 'feature',
            'id': 'f1',
            'productId': 'p1',
            'fill': '#ffaed1',
            'sticker': 'hamburger',
            'x': 50,
            'y': 50,
            'size': 100,
            'opacity': 90,
            'blur': 1
        },
        {
            'kind': 'banner',
            'id': 'banner'
        },
        {
            'kind': 'products',
            'id': 'products'
        }
    ]
};
    test('only this business can save its uploaded banner and category art', async () => {
        const old = process.env.CLOUDINARY_CLOUD_NAME;
        process.env.CLOUDINARY_CLOUD_NAME = 'test';
        try {
            const {save} = lab();
            const design = structuredClone(sections);
            const image = 'https://res.cloudinary.com/test/image/upload/v1/azaman/storefronts/' + BIZ + '/01234567-1234-4321-1234-012345678912.webp';
            const art = { image, x:50,y:50,size:100,opacity:100,blur:0,rotation:0,sticker:null };
            design.blocks[1].layers = [art];
            design.categoryArt = [{...art,name:'Grill',productId:'p1',fill:'#ffffff'}];
            expect((await save(full({sections:design}))).status).toBe(200);
            for (const other of [image.replace(BIZ,'other'),image.replace('test/','other/'),'http://example.org/file']) {
                art.image = other;
                expect((await save(full({sections:design}))).status).toBe(400);
            }
        } finally {
            if (old === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
            else process.env.CLOUDINARY_CLOUD_NAME = old;
        }
    });

    test('discovery batches published shapes without exposing the design', async () => {
        const { applyPublishedPhotos } = require('../services/marketplace/discoveryService')._internal;
        const experience = full({ sections: { ...sections, forms: { discovery:'portrait' } } });
        const findMany = jest.fn().mockResolvedValue([
            { businessProfileId:'open', layoutJson:{ experience } },
            { businessProfileId:'paused', layoutJson:{ experience } },
        ]);
        const items = [{businessId:'open'}, {businessId:'paused'}, {businessId:'open'}];
        const rows = items.map(({businessId:id}) => ({ businessProfile: {
            id, category:'RETAIL', storefrontDisabled:id === 'paused',
        }}));
        await applyPublishedPhotos({ businessStorefrontLayout:{ findMany } }, rows, items);
        expect(findMany).toHaveBeenCalledTimes(1);
        expect(findMany.mock.calls[0][0].where).toEqual({ status:'PUBLISHED',businessProfileId:{in:['open']} });
        expect(items).toEqual([{businessId:'open',discoveryPhoto:'portrait'}, {businessId:'paused'}, {businessId:'open',discoveryPhoto:'portrait'}]);
    });

    test.each(['classic', 'soft', 'square', 'round'])('preserves %s product action corners through publication', async (corners) => {
        const { save, stored, publish, publicRead } = lab();
        const variant = { ...sections, forms: { card: 'alternating', corners } };
        expect((await save(full({ sections: variant }))).status).toBe(200);
        expect(stored().sections.forms).toEqual(variant.forms);
        await publish();
        expect((await publicRead()).body.data.sections).toEqual(variant);
    });

    test.each(['swipeStack', 'swipeMosaic'])('publishes the %s product form', async (card) => {
        const { save, publish, stored, publicRead } = lab();
        const variant = { ...sections, forms: { card } };
        expect((await save(full({ sections: variant }))).status).toBe(200);
        expect(stored().sections.forms.card).toBe(card);
        await publish();
        expect((await publicRead()).body.data.sections).toEqual(variant);
    });

    test('publishes independent banner transforms and a cropped category photo', async () => {
        const { save, get, publish, publicRead, stored } = lab();
        const layer = { x: 15, y: 80, size: 70, rotation: -30, sticker: 'pizza', opacity: 85, blur: 1 };
        const category = { ...layer, name: 'Lunch', productId: 'p1', fill: '#ffaed1', sticker: null, size: 215 };
        const design = structuredClone(sections);
        design.forms = { card:'alternating', basket:'ruled', checkout:'ledger', receipt:'ticket', discovery:'portrait' };
        design.flow = 'capsules';
        design.blocks[1].composition = 'poster';
        design.categoryArt = [category];
        const caption = { ...layer, sticker:null, text:'Fresh today', ink:'#171914', face:'serif' };
        design.blocks[1].layers = [layer, { ...layer, x: 75, rotation: 22 }, caption];
        expect((await save(full({ sections: design }))).status).toBe(200);
        const before = structuredClone(stored());
        for (const patch of [{ forms: { corners: 'expression()' } }, { forms: { corners: 4 } }, { forms: { price:'fake' } }, { forms: { receipt:'paid' } }, { forms:null }, { categoryArt: [category, category] }, { categoryArt: [{ ...category, url: 'file' }] },
            { categoryArt: [{ ...category, rotation: 181 }] }, { categoryArt: null }]) {
            expect((await save({ sections: { ...design, ...patch } })).status).toBe(400);
        }
        for (const layers of [[{ ...caption, face:'remote' }], [{ ...caption, text:'x'.repeat(49) }],
            [{ ...caption, text:' ' }], [{ ...layer, sticker: 'unknown' }], [null], Array(6).fill(layer), [{ ...layer, price: 5 }]]) {
            const invalid = structuredClone(design);
            invalid.blocks[1].layers = layers;
            expect((await save({ sections: invalid })).status).toBe(400);
        }
        expect(stored()).toEqual(before);
        await publish();
        expect((await publicRead()).body.data.sections).toEqual(design);
        expect((await get()).body.data.blueprint.sections).toEqual(design);
    });
    test('keeps sections through older saves and only publishes on request', async () => {
        const { save, get, publish, publicRead } = lab();
        expect((await save(full({ sections }))).status).toBe(200);
        expect((await save({ components: parts({ body: 'paper' }) })).body.data.sections).toEqual(sections);
        expect((await publicRead()).status).toBe(404);
        await publish();
        expect((await publicRead()).body.data.sections).toEqual(sections);
        expect((await get()).body.data.blueprint.sections).toEqual(sections);
        expect((await save({ sections: null })).body.data).not.toHaveProperty('sections');
        expect((await publicRead()).body.data.sections).toEqual(sections);
    });
    test.each([{ x: -1 }, { size: 180 }, { sticker: '../secret' }, { price: 1 }, { productId: '' }, { id: 'products' }])(
        'refuses invalid feature %j before writing', async patch => {
            const { save, stored } = lab();
            await save(full());
            const before = structuredClone(stored());
            const blocks = sections.blocks.map(b => b.kind === 'feature' ? { ...b, ...patch } : b);
            const res = await save({ sections: { ...sections, blocks } });
            expect(res.status).toBe(400);
            expect(res.body.code).toBe('INVALID_SECTIONS');
            expect(stored()).toEqual(before);
        });
});

describe('mandatory storefront welcome', () => {
    const signature = { version: 1, template: 'signature', palette: 'brand', motion: 'settle' };
    const curtain = { version: 1, template: 'curtain', palette: 'logo', motion: 'reveal' };

    test.each(Object.keys(EXPECTED_TEMPLATES))('%s gets a welcome even if the business never edited the style', async category => {
        const { publish, publicRead, publicRender, stored, state } = lab({ category });
        const before = copy(stored());
        await publish();
        const snapshot = copy(state.versions[0]);
        const result = (await publicRender().expect(200)).body.data;
        expect(result.experience.welcome).toEqual(signature);
        expect((await publicRead().expect(200)).body.data.welcome).toEqual(signature);
        expect(snapshot.layoutJson.experience).toEqual(before);
        expect(state.versions[0]).toEqual(snapshot);
        for (const welcome of [null, false, { enabled: false }]) {
            const original = { welcome, welcomePlacement: 'left' };
            const effective = normalizeExperienceBlueprint(original, category);
            expect(effective.welcome).toEqual(signature);
            expect(effective).not.toHaveProperty('welcomePlacement');
            expect(original).toEqual({ welcome, welcomePlacement: 'left' });
        }
    });

    test.each(Object.keys(EXPECTED_TEMPLATES))('%s serves the published welcome and brand together, then resets legacy opt-outs to Signature', async category => {
        const { business, get, save, publishFromStudio, publicRead, publicRender } = lab({ category });
        const brand = {
            logoUrl: 'https://example.test/logo.png', coverPhotoUrl: 'https://example.test/cover.png',
            brandAccentColor: '#296852', brandNeutralColor: '#F1F5FA',
        };
        Object.assign(business, brand);
        const welcome = { welcome: curtain, welcomePlacement: 'left' };
        await save(welcome).expect(200);
        await publicRender().expect(404);
        await publishFromStudio().expect(200);
        const published = (await publicRender().expect(200)).body.data;
        expect(published.business).toMatchObject({ category, ...brand });
        expect(published.experience).toMatchObject(welcome);
        expect(published.experience.welcome).toEqual(curtain);
        expect(published.experience).toEqual((await publicRead().expect(200)).body.data);

        await get().expect(200);
        await save({ welcome: null }).expect(200);
        expect((await publicRender()).body.data.experience).toMatchObject(welcome);
        await publishFromStudio('publish-safe').expect(200);
        const reset = (await publicRender().expect(200)).body.data;
        expect(reset.business).toMatchObject({ category, ...brand });
        expect(reset.experience.welcome).toEqual(signature);
        expect(reset.experience).not.toHaveProperty('welcomePlacement');
        expect(reset.experience).toEqual((await publicRead().expect(200)).body.data);
    });

    test('an in-flight render cannot restore an old welcome after the business republishes', async () => {
        const { prisma, get, save, publishFromStudio, publicRender } = lab({ category: 'HOSPITALITY' });
        await save({ welcome: signature }).expect(200);
        await publishFromStudio().expect(200);
        await get().expect(200);
        await save({ welcome: curtain, welcomePlacement: 'center' }).expect(200);
        let release;
        const blocked = new Promise(resolve => { release = resolve; });
        const readingOldLayout = new Promise(resolve => {
            prisma.businessStorefrontWidgetCatalog.findMany.mockImplementationOnce(() => {
                resolve();
                return blocked;
            });
        });
        const earlier = renderStorefront(prisma, BIZ);
        await readingOldLayout;
        try {
            await publishFromStudio('publish-safe').expect(200);
            expect((await publicRender()).body.data.experience.welcome).toEqual(curtain);
        } finally {
            release([]);
            await earlier;
        }
        expect((await publicRender()).body.data.experience).toMatchObject({ welcome: curtain, welcomePlacement: 'center' });
    });

    test('visitors share only the same store read and a failed read can be retried', async () => {
        const { prisma, publishFromStudio, publicRender } = lab({ experience: { welcome: signature } });
        await publishFromStudio().expect(200);
        const layouts = prisma.businessStorefrontLayout.findUnique;
        layouts.mockClear().mockRejectedValueOnce(new Error('Read interrupted'));
        const visitors = await Promise.allSettled([
            renderStorefront(prisma, BIZ), renderStorefront(prisma, BIZ),
        ]);
        expect(visitors.map(visitor => visitor.status)).toEqual(['rejected', 'rejected']);
        expect(layouts).toHaveBeenCalledTimes(1);
        const other = lab({ category: 'FUEL' });
        const [first, second] = await Promise.all([
            renderStorefront(prisma, BIZ), renderStorefront(other.prisma, 'other-store'),
        ]);
        expect(first.experience.welcome).toEqual(signature);
        expect(second).toBeNull();
        expect((await publicRender()).body.data.experience.welcome).toEqual(signature);
        expect(layouts).toHaveBeenCalledTimes(2);
    });

    test('a failed Redis write cannot restore a withdrawn welcome in the memory fallback', async () => {
        const { prisma, publishFromStudio } = lab({ experience: { welcome: signature } });
        await publishFromStudio().expect(200);
        let failWrite;
        const delayedWrite = new Promise((resolve, reject) => { failWrite = reject; });
        const redis = { status: 'ready', del: jest.fn(async () => 1) };
        const started = new Promise(resolve => {
            redis.eval = jest.fn().mockResolvedValueOnce([null, 'ticket']).mockImplementationOnce(() => {
                resolve();
                return delayedWrite;
            });
        });
        let service;
        jest.isolateModules(() => {
            jest.spyOn(require('../src/lib/redisConnection'), 'getRedis').mockReturnValue(redis);
            jest.spyOn(require('../services/storefrontService'), 'validateNitroEligibility').mockResolvedValue({ eligible: true });
            service = require('../services/storefrontRenderService');
        });
        const earlier = service.renderStorefront(prisma, BIZ);
        await started;
        await service.invalidateCache(BIZ);
        redis.status = 'close';
        failWrite(new Error('Connection lost'));
        await earlier;
        expect(service._memoryCache.size).toBe(0);
    });

    test.each(Object.keys(EXPECTED_TEMPLATES))('%s preserves placement separately from the four-field welcome', async category => {
        const { get, save, stored, state, publish, publicRead } = lab({ category });
        const first = await save({ welcome: signature });
        expect(first.body.data).not.toHaveProperty('welcomePlacement');
        const left = await save({ welcomePlacement: 'left' });
        expect(left.body.data.welcome).toEqual(signature);
        expect(left.body.data.welcomePlacement).toBe('left');
        await save({ welcome: curtain });
        await save({ motion: { tempo: 'RELAXED' } });
        expect(stored().welcome).toEqual(curtain);
        expect(stored().welcomePlacement).toBe('left');
        await publish();
        expect(state.versions[0].layoutJson.experience.welcomePlacement).toBe('left');
        expect((await publicRead()).body.data).toMatchObject({ welcome: curtain, welcomePlacement: 'left' });
        expect((await get()).body.data.blueprint.welcomePlacement).toBe('left');

        const center = await save({ welcomePlacement: 'center' });
        expect(center.body.data.welcomePlacement).toBe('center');
        expect((await publicRead()).body.data.welcomePlacement).toBe('left');
        await publish();
        await invalidateCache(BIZ);
        expect((await publicRead()).body.data.welcomePlacement).toBe('center');
    });

    test('resetting the welcome removes old placement and permits a fresh choice on the default', async () => {
        const { save, stored } = lab({ experience: { welcome: signature, welcomePlacement: 'left' } });
        const cleared = await save({ welcome: null });
        expect(cleared.body.data.welcome).toEqual(signature);
        expect(cleared.body.data).not.toHaveProperty('welcomePlacement');
        await save({ welcomePlacement: 'left' });
        expect(stored()).toMatchObject({ welcome: signature, welcomePlacement: 'left' });
        await save({ welcome: curtain });
        expect(stored()).toMatchObject({ welcome: curtain, welcomePlacement: 'left' });
    });

    test.each(['right', 'left ', 'CENTER', false, 1, ['left'], { position: 'left' }].map(value => [value]))(
        'refuses invalid placement %j atomically and drops only the bad setting on read', async welcomePlacement => {
            const before = { welcome: signature, welcomePlacement: 'left' };
            const { save, state, stored } = lab({ experience: before });
            const result = await save({ welcome: curtain, welcomePlacement });
            expect([result.status, result.body.code]).toEqual([400, 'INVALID_WELCOME']);
            expect(state.writes).toBe(0);
            expect(stored()).toEqual(before);
            const read = normalizeExperienceBlueprint({ welcome: signature, welcomePlacement }, 'RETAIL');
            expect(read.welcome).toEqual(signature);
            expect(read).not.toHaveProperty('welcomePlacement');
        },
    );

    test('cached orphan placement cannot change the default logo position', async () => {
        const { prisma, publish, publicRead } = lab();
        await publish();
        const cached = await renderStorefront(prisma, BIZ);
        delete cached.experience.welcome;
        cached.experience.welcomePlacement = 'left';
        const data = (await publicRead()).body.data;
        expect(data.welcome).toEqual(signature);
        expect(data).not.toHaveProperty('welcomePlacement');
    });

    test.each(Object.keys(EXPECTED_TEMPLATES))('%s can use every welcome on the default storefront', async category => {
        const { get, save, stored, state, publicRead, prisma } = lab({ category });
        const initial = (await get()).body.data;
        expect(initial.defaults.welcome).toEqual(signature);
        expect(initial.blueprint.welcome).toEqual(signature);
        for (const template of ['signature', 'curtain']) {
            for (const palette of ['brand', 'logo']) {
                for (const motion of ['settle', 'reveal']) {
                    const welcome = { version: 1, template, palette, motion };
                    const saved = await save({ welcome });
                    expect(saved.status).toBe(200);
                    expect(saved.body.data).toEqual({ ...initial.blueprint, welcome });
                    expect(stored().welcome).toEqual(welcome);
                }
            }
        }
        expect((await publicRead()).status).toBe(404);
        prisma.azmStake = { findMany: jest.fn(async () => []) };
        const version = state.rows.get('DRAFT').updatedAt.toISOString();
        await publishLayoutSafe(prisma, BIZ, OWNER, version);
        expect(state.versions[0].layoutJson.experience.welcome).toEqual(curtain);
        expect((await publicRead()).body.data.welcome).toEqual(curtain);
        expect((await get()).body.data.blueprint.welcome).toEqual(curtain);
    });

    test('older clients preserve the welcome, and resetting it requires a current draft and publication', async () => {
        const { get, save, publish, publicRead, stored, business } = lab();
        business.businessMeta.experienceBlueprint = { welcome: curtain };
        const saved = await save({ presentation: look(), welcome: curtain });
        await save({ presentation: null });
        expect(stored()).not.toHaveProperty('presentation');
        expect(stored().welcome).toEqual(curtain);
        const stale = await save({ expectedUpdatedAt: saved.body.draftUpdatedAt, welcome: null });
        expect(stale.status).toBe(409);
        await publish();
        expect((await publicRead()).body.data.welcome).toEqual(curtain);
        await get();
        expect((await save({ welcome: null })).body.data.welcome).toEqual(signature);
        await save({ motion: { tempo: 'QUICK' } });
        expect(stored().welcome).toEqual(signature);
        expect((await publicRead()).body.data.welcome).toEqual(curtain);
        await publish();
        await invalidateCache(BIZ);
        expect((await publicRead()).body.data.welcome).toEqual(signature);
        expect((await get()).body.data.blueprint.welcome).toEqual(signature);
    });

    test.each([
        ...Object.keys(signature).map(field => [`missing ${field}`, { ...signature, [field]: undefined }]),
        ['a disabled flag', false],
        ['an off switch', { ...signature, enabled: false }],
        ['an array', [signature]],
        ['a scalar', 'signature'],
        ['a version string', { ...signature, version: '1' }],
        ['a future version', { ...signature, version: 2 }],
        ['a custom template', { ...signature, template: 'custom' }],
        ['placement inside the legacy welcome', { ...signature, placement: 'left' }],
        ['a custom palette', { ...signature, palette: '#010203' }],
        ['an animation file', { ...signature, motion: 'https://example.invalid/animation.json' }],
        ['a script', { ...signature, script: 'run()' }],
        ['a logo override', { ...signature, logoUrl: 'https://example.invalid/other.png' }],
        ['a service instruction', { ...signature, serviceMode: 'DELIVERY' }],
        ['a prototype key', { ...signature, ['__proto__']: {} }],
    ])('refuses %s atomically and replaces it with Signature on old public snapshots', async (_name, welcome) => {
        const prior = { presentation: look(), welcome: curtain };
        const { save, state, stored, publicRead, get } = lab({ experience: prior });
        const response = await save({ presentation: null, welcome });
        expect([response.status, response.body.code]).toEqual([400, 'INVALID_WELCOME']);
        expect(state.writes).toBe(0);
        expect(stored()).toEqual(prior);

        state.rows.set('PUBLISHED', { ...state.rows.get('DRAFT'), status: 'PUBLISHED',
            layoutJson: { tiles: [], experience: { ...prior, welcome } } });
        const published = (await publicRead()).body.data;
        expect(published.welcome).toEqual(signature);
        expect(published.presentation).toEqual(look());
        expect((await get()).body.data.blueprint.welcome).toEqual(curtain);
    });

    test('unsupported categories cannot opt in and a future page format cannot activate a welcome', async () => {
        const { save, state } = lab({ category: 'OTHER' });
        const response = await save({ welcome: signature });
        expect([response.status, response.body.code]).toEqual([400, 'INVALID_WELCOME']);
        expect(state.writes).toBe(0);
        expect(normalizeExperienceBlueprint({ welcome: signature }, 'OTHER')).not.toHaveProperty('welcome');
        const editor = lab({ experience: { welcome: curtain } });
        const future = await editor.save({ schemaVersion: 2, welcome: signature });
        expect([future.status, future.body.code]).toEqual([400, 'INVALID_WELCOME']);
        expect(editor.stored().welcome).toEqual(curtain);
        expect(normalizeExperienceBlueprint({ schemaVersion: 2, welcome: signature }, 'RETAIL')).not.toHaveProperty('welcome');
    });

    test('the profile copy follows the same write rules and leaves service settings alone', async () => {
        const row = { id: BIZ, category: 'FUEL', businessMeta: { other: true, experienceBlueprint: { welcome: curtain } } };
        const tx = {
            $queryRaw: jest.fn(async () => [row]),
            businessProfile: { update: jest.fn(async ({ data }) => Object.assign(row, data)) },
        };
        const prisma = { $transaction: fn => fn(tx) };
        expect((await saveExperienceBlueprint(prisma, BIZ, {})).welcome).toEqual(curtain);
        await expect(saveExperienceBlueprint(prisma, BIZ, { welcome: { ...signature, grade: 'PETROL' } }))
            .rejects.toMatchObject({ code: 'INVALID_WELCOME', statusCode: 400 });
        expect(tx.businessProfile.update).toHaveBeenCalledTimes(1);
        expect((await saveExperienceBlueprint(prisma, BIZ, { welcome: null })).welcome).toEqual(signature);
        expect(row.businessMeta.other).toBe(true);
    });

    test('an unsupported cached welcome falls back to Signature without losing the rest of the published snapshot', async () => {
        const { prisma, publish, publicRead } = lab({ experience: { presentation: look(), welcome: signature } });
        await publish();
        const cached = await renderStorefront(prisma, BIZ);
        cached.experience.welcome.version = 42;
        const result = await publicRead();
        expect(result.body.data.welcome).toEqual(signature);
        expect(result.body.data.presentation).toEqual(look());
    });
});

if (process.env.STUDIO_EXPORT) {
    test('publishes the exact section design exported by Experience Studio', async () => {
        const fs = require('node:fs');
        const path = process.env.STUDIO_EXPORT;
        const input = JSON.parse(fs.readFileSync(path, 'utf8'));
        const { save, publish, publicRead, get } = lab({ category: process.env.STUDIO_CATEGORY || 'RETAIL' });
        expect((await save(input)).status).toBe(200);
        expect((await publicRead()).status).toBe(404);
        await publish();
        const data = (await publicRead()).body.data;
        expect(data.sections).toEqual(input.sections);
        expect((await get()).body.data.blueprint.sections).toEqual(input.sections);
        fs.writeFileSync(path + '.published', JSON.stringify(data));
    });
}
