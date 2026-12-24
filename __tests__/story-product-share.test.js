// __tests__/story-product-share.test.js
// =============================================================================
// Sharing a public marketplace product to the author's OWN personal story.
//
// Covers StoryService.createFromProduct (services/storyService.js): the public
// shelf gate, the "no DDL / no impersonation" contract (businessProfileId stays
// null, the product reference travels as a canonical azaman.tech caption link),
// and the composed caption. Pure unit test over a fake prisma — no database.
// =============================================================================

const StoryService = require('../services/storyService');

function makeProduct(overrides = {}) {
    return {
        id: 'prod-1',
        isActive: true,
        isAvailable: true,
        stockQty: null,
        outOfStockDisplay: 'SHOW_SOLD_OUT',
        imageUrls: ['https://cdn.azaman.me/p/one.jpg'],
        businessProfile: { id: 'bp-1', bizId: 'BIZ-123456789', isSuspended: false },
        ...overrides,
    };
}

function fakePrisma({ product } = {}) {
    const created = [];
    return {
        created,
        businessProduct: {
            findUnique: async () => product ?? null,
        },
        friendship: {
            findMany: async () => [],
        },
        story: {
            create: async ({ data, include }) => {
                const row = {
                    id: 777,
                    createdAt: new Date('2026-12-21T00:00:00.000Z'),
                    ...data,
                    user: include ? { id: data.userId, username: 'me', profilePictureUrl: null } : undefined,
                };
                created.push(data);
                return row;
            },
        },
    };
}

const service = (prisma) => new StoryService(null, prisma, null, null);

describe('StoryService.createFromProduct', () => {
    test('creates a PERSONAL story from a public product, no impersonation, link in caption', async () => {
        const prisma = fakePrisma({ product: makeProduct() });
        const story = await service(prisma).createFromProduct({ authorId: 42, productId: 'prod-1' });

        expect(prisma.created).toHaveLength(1);
        const data = prisma.created[0];
        expect(data.userId).toBe(42);
        // Never attributed to the shop — a personal story, not a business one.
        expect(data.businessProfileId).toBeNull();
        // The product's own public photo becomes the story media.
        expect(data.mediaUrl).toBe('https://cdn.azaman.me/p/one.jpg');
        // The product reference travels as a canonical azaman.tech link.
        expect(data.caption).toBe('https://azaman.tech/business/BIZ-123456789?product=prod-1');
        // A real 24h-expiry Story row comes back (single story authority).
        expect(story.id).toBe(777);
        expect(data.expiresAt instanceof Date).toBe(true);
    });

    test('a note is kept and the product link is appended below it', async () => {
        const prisma = fakePrisma({ product: makeProduct() });
        await service(prisma).createFromProduct({
            authorId: 1, productId: 'prod-1', caption: '  Loving this  ',
        });
        expect(prisma.created[0].caption).toBe(
            'Loving this\nhttps://azaman.tech/business/BIZ-123456789?product=prod-1',
        );
    });

    test('picks the first https photo and skips non-https entries', async () => {
        const prisma = fakePrisma({
            product: makeProduct({
                imageUrls: ['art:bundled', 'http://insecure/x.jpg', 'https://cdn.azaman.me/p/real.jpg'],
            }),
        });
        await service(prisma).createFromProduct({ authorId: 1, productId: 'prod-1' });
        expect(prisma.created[0].mediaUrl).toBe('https://cdn.azaman.me/p/real.jpg');
    });

    test('the link uses the stored product id and percent-encodes both parts', async () => {
        const prisma = fakePrisma({
            product: makeProduct({
                id: 'p x',
                businessProfile: { id: 'bp-1', bizId: 'BIZ 1', isSuspended: false },
            }),
        });
        // The raw request id is ignored — the authoritative stored id is used.
        await service(prisma).createFromProduct({ authorId: 1, productId: 'anything' });
        expect(prisma.created[0].caption).toBe('https://azaman.tech/business/BIZ%201?product=p%20x');
    });

    const refusals = [
        ['missing productId', null, { authorId: 1 }],
        ['unknown product', { product: null }, { authorId: 1, productId: 'nope' }],
        ['suspended business', { product: makeProduct({ businessProfile: { id: 'bp-1', bizId: 'BIZ-1', isSuspended: true } }) }, { authorId: 1, productId: 'prod-1' }],
        ['paused store', { product: makeProduct({ businessProfile: { bizId: 'BIZ-1', isPausedByOwner: true } }) }, { authorId: 1, productId: 'prod-1' }],
        ['invalid photo URL', { product: makeProduct({ imageUrls: ['https://'] }) }, { authorId: 1, productId: 'prod-1' }],
        ['inactive product', { product: makeProduct({ isActive: false }) }, { authorId: 1, productId: 'prod-1' }],
        ['unavailable product', { product: makeProduct({ isAvailable: false }) }, { authorId: 1, productId: 'prod-1' }],
        ['hidden tracked product at zero stock', { product: makeProduct({ outOfStockDisplay: 'HIDE', stockQty: 0 }) }, { authorId: 1, productId: 'prod-1' }],
        ['no public photo', { product: makeProduct({ imageUrls: ['art:bundled', 'http://insecure/x.jpg'] }) }, { authorId: 1, productId: 'prod-1' }],
        ['business without a bizId', { product: makeProduct({ businessProfile: { id: 'bp-1', bizId: null, isSuspended: false } }) }, { authorId: 1, productId: 'prod-1' }],
    ];

    test.each(refusals)('refuses: %s (nothing is written)', async (_label, fakeArgs, call) => {
        const prisma = fakePrisma(fakeArgs ?? {});
        await expect(service(prisma).createFromProduct(call)).rejects.toThrow();
        expect(prisma.created).toHaveLength(0);
    });

    test('a tracked product at zero but set to SHOW_SOLD_OUT is still shareable', async () => {
        const prisma = fakePrisma({ product: makeProduct({ stockQty: 0, outOfStockDisplay: 'SHOW_SOLD_OUT' }) });
        await service(prisma).createFromProduct({ authorId: 1, productId: 'prod-1' });
        expect(prisma.created).toHaveLength(1);
    });
});

jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn() }));
jest.mock('../src/config/logger', () => ({ error: jest.fn() }));
const { createStory } = require('../controllers/storyController');

describe('Story publication responses', () => {
    async function publish(storyService) {
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await createStory({
            app: { get: () => storyService },
            user: { id: 1 },
            body: { productId: 'prod-1', linkedBizId: 'ignored', authorId: 2 },
        }, res);
        return res;
    }

    test('uses the signed-in author and returns the published record', async () => {
        const stories = { createFromProduct: jest.fn().mockResolvedValue({ id: 7 }) };
        const res = await publish(stories);
        expect(stories.createFromProduct).toHaveBeenCalledWith({ authorId: 1, productId: 'prod-1', caption: undefined });
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith({ success: true, story: { id: 7 } });
    });

    test('a missing item returns a refusal', async () => {
        const res = await publish(service(fakePrisma({ product: null })));
        expect(res.status).toHaveBeenCalledWith(400);
    });

    test('an interrupted write cannot claim that the story was refused', async () => {
        const res = await publish({ createFromProduct: jest.fn().mockRejectedValue(new Error('internal detail')) });
        expect(res.status).toHaveBeenCalledWith(500);
        expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Could not confirm story publication.' });
    });
});
