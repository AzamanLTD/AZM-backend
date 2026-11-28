// =============================================================================
// /api/showcases — the slideshow on a business page.
//
// Before: the controller called functions its adapter never exported and the
// adapter imported the service class wrongly, so every call failed, even the
// public list. The version routes (publish, versions, revert) took the
// business id from the URL with no check, so any signed-in user could read
// another business's versions or wipe its slides by restoring one.
//
// Now: only the owner, or staff with marketing.publish / showcase.manage /
// storefront.manage, can change a showcase, and only their own business's.
// The public list works.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../services/businessActor', () => ({ resolveBusinessActor: jest.fn() }));

const { resolveBusinessActor } = require('../services/businessActor');
const ctrl = require('../controllers/showcaseController');

function fakePrisma(seed = {}) {
    const slides = (seed.slides || []).map((s) => ({ isActive: true, displayOrder: 0, mediaType: 'IMAGE', ...s }));
    const versions = (seed.versions || []).map((v) => ({ createdAt: new Date('2026-11-01T10:00:00Z'), ...v }));
    const match = (row, where = {}) => Object.entries(where).every(([k, v]) => {
        if (v && typeof v === 'object' && Array.isArray(v.in)) return v.in.includes(row[k]);
        return row[k] === v;
    });
    let n = 0;
    const prisma = {
        slides,
        versions,
        businessShowcase: {
            count: jest.fn(async ({ where }) => slides.filter((r) => match(r, where)).length),
            findFirst: jest.fn(async ({ where, orderBy }) => {
                const rows = slides.filter((r) => match(r, where));
                if (orderBy && orderBy.displayOrder === 'desc') rows.sort((a, b) => b.displayOrder - a.displayOrder);
                return rows[0] || null;
            }),
            findMany: jest.fn(async ({ where }) => slides.filter((r) => match(r, where))
                .sort((a, b) => a.displayOrder - b.displayOrder)),
            create: jest.fn(async ({ data }) => { const row = { id: `s-new-${++n}`, ...data }; slides.push(row); return row; }),
            update: jest.fn(async ({ where, data }) => Object.assign(slides.find((r) => r.id === where.id), data)),
            updateMany: jest.fn(async ({ where, data }) => {
                const rows = slides.filter((r) => match(r, where));
                rows.forEach((r) => Object.assign(r, data));
                return { count: rows.length };
            }),
            deleteMany: jest.fn(async ({ where }) => {
                const keep = slides.filter((r) => !match(r, where));
                const count = slides.length - keep.length;
                slides.splice(0, slides.length, ...keep);
                return { count };
            }),
            createMany: jest.fn(async ({ data }) => { data.forEach((d) => slides.push({ id: `s-new-${++n}`, ...d })); return { count: data.length }; }),
        },
        storefrontVersion: {
            create: jest.fn(async ({ data }) => { const row = { id: `v-new-${++n}`, createdAt: new Date(), ...data }; versions.push(row); return row; }),
            findMany: jest.fn(async ({ where }) => versions.filter((r) => match(r, where))),
            findFirst: jest.fn(async ({ where }) => versions.find((r) => match(r, where)) || null),
        },
    };
    prisma.$transaction = jest.fn(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)));
    return prisma;
}

const call = async (handler, prisma, { params = {}, body = {}, user = { id: 31 } } = {}) => {
    const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r);
    await handler({ prisma, app: { get: () => prisma }, params, body, user }, r);
    return { status: r.status.mock.calls.length ? r.status.mock.calls[0][0] : 200, body: r.json.mock.calls[0][0] };
};

const actsFor = (businessProfileId) => resolveBusinessActor.mockResolvedValue({ businessProfileId, ownerUserId: 7, actorUserId: 31, isOwner: false, permissions: ['showcase.manage'] });

beforeEach(() => jest.clearAllMocks());

test('the public list works and shows active slides only', async () => {
    const prisma = fakePrisma({ slides: [
        { id: 's1', businessProfileId: 'bp-A', mediaUrl: 'https://x/1.jpg' },
        { id: 's2', businessProfileId: 'bp-A', mediaUrl: 'https://x/2.jpg', isActive: false },
    ] });
    const out = await call(ctrl.list, prisma, { params: { businessProfileId: 'bp-A' } });
    expect(out.status).toBe(200);
    expect(out.body.items.map((s) => s.id)).toEqual(['s1']);
});

test('changing a showcase asks for marketing.publish, showcase.manage or storefront.manage', async () => {
    resolveBusinessActor.mockResolvedValue(null);
    const prisma = fakePrisma();
    const out = await call(ctrl.add, prisma, { body: { mediaUrl: 'https://x/1.jpg' } });
    expect(out.status).toBe(403);
    expect(resolveBusinessActor.mock.calls[0][2]).toEqual({ anyOf: ['marketing.publish', 'showcase.manage', 'storefront.manage'] });
    expect(prisma.businessShowcase.create).not.toHaveBeenCalled();
});

test('a slide is added to the business the caller acts for, never one named in the body', async () => {
    actsFor('bp-A');
    const prisma = fakePrisma({ slides: [{ id: 's1', businessProfileId: 'bp-A', mediaUrl: 'https://x/1.jpg', displayOrder: 4 }] });
    const named = await call(ctrl.add, prisma, { body: { businessProfileId: 'bp-B', mediaUrl: 'https://x/2.jpg' } });
    expect(named.status).toBe(404);
    const out = await call(ctrl.add, prisma, { body: { businessProfileId: 'bp-A', mediaUrl: 'https://x/2.jpg', caption: 'Lobby' } });
    expect(out.status).toBe(201);
    expect(out.body.item).toEqual(expect.objectContaining({ businessProfileId: 'bp-A', displayOrder: 5, caption: 'Lobby' }));
});

test('a link that is not http(s) is refused', async () => {
    actsFor('bp-A');
    const prisma = fakePrisma();
    const out = await call(ctrl.add, prisma, { body: { mediaUrl: 'javascript:alert(1)' } });
    expect(out.status).toBe(400);
    expect(prisma.businessShowcase.create).not.toHaveBeenCalled();
});

test("another business's slide reads as not found for update, remove and reorder", async () => {
    actsFor('bp-A');
    const prisma = fakePrisma({ slides: [
        { id: 'a1', businessProfileId: 'bp-A', mediaUrl: 'https://x/a.jpg' },
        { id: 'b1', businessProfileId: 'bp-B', mediaUrl: 'https://x/b.jpg' },
    ] });
    expect((await call(ctrl.update, prisma, { params: { id: 'b1' }, body: { caption: 'mine now' } })).status).toBe(404);
    expect((await call(ctrl.delete, prisma, { params: { id: 'b1' } })).status).toBe(404);
    expect((await call(ctrl.reorder, prisma, { body: { orderedIds: ['a1', 'b1'] } })).status).toBe(404);
    expect(prisma.slides.find((s) => s.id === 'b1')).toEqual(expect.objectContaining({ isActive: true, displayOrder: 0 }));
    expect(prisma.slides.find((s) => s.id === 'b1').caption).toBeUndefined();
});

test("reorder takes the portal's { slides: [{ id, sortOrder }] } shape", async () => {
    actsFor('bp-A');
    const prisma = fakePrisma({ slides: [
        { id: 'a1', businessProfileId: 'bp-A', mediaUrl: 'https://x/1.jpg', displayOrder: 0 },
        { id: 'a2', businessProfileId: 'bp-A', mediaUrl: 'https://x/2.jpg', displayOrder: 1 },
    ] });
    const out = await call(ctrl.reorder, prisma, { body: { slides: [{ id: 'a2', sortOrder: 0 }, { id: 'a1', sortOrder: 1 }] } });
    expect(out.status).toBe(200);
    expect(prisma.slides.find((s) => s.id === 'a2').displayOrder).toBe(0);
    expect(prisma.slides.find((s) => s.id === 'a1').displayOrder).toBe(1);
});

test("versions of another business can't be read, saved or restored", async () => {
    actsFor('bp-A');
    const prisma = fakePrisma({
        slides: [{ id: 'b1', businessProfileId: 'bp-B', mediaUrl: 'https://x/b.jpg' }],
        versions: [{ id: 'vb', businessProfileId: 'bp-B', snapshot: [] }],
    });
    expect((await call(ctrl.listVersions, prisma, { params: { businessProfileId: 'bp-B' } })).status).toBe(404);
    expect((await call(ctrl.publishVersion, prisma, { params: { businessProfileId: 'bp-B' } })).status).toBe(404);
    expect((await call(ctrl.revertToVersion, prisma, { params: { businessProfileId: 'bp-B', versionId: 'vb' } })).status).toBe(404);
    expect(prisma.businessShowcase.deleteMany).not.toHaveBeenCalled();
    expect(prisma.slides).toHaveLength(1);
});

test('saving and restoring a version on your own business', async () => {
    actsFor('bp-A');
    const prisma = fakePrisma({ slides: [
        { id: 'a1', businessProfileId: 'bp-A', mediaUrl: 'https://x/1.jpg', displayOrder: 0, caption: 'Front' },
    ] });
    const saved = await call(ctrl.publishVersion, prisma, { params: { businessProfileId: 'bp-A' }, body: { label: 'Launch' } });
    expect(saved.status).toBe(201);
    expect(saved.body.version).toEqual(expect.objectContaining({ businessProfileId: 'bp-A', label: 'Launch', publishedBy: '31' }));

    // Change the slides, then restore the saved version.
    prisma.slides.splice(0, 1, { id: 'a9', businessProfileId: 'bp-A', mediaUrl: 'https://x/9.jpg', isActive: true, displayOrder: 0 });
    const restored = await call(ctrl.revertToVersion, prisma, { params: { businessProfileId: 'bp-A', versionId: saved.body.version.id } });
    expect(restored.status).toBe(200);
    expect(prisma.slides.map((s) => s.mediaUrl)).toEqual(['https://x/1.jpg']);
    expect(prisma.versions).toHaveLength(2); // the restore is itself saved
    expect(prisma.$transaction).toHaveBeenCalled();
});
