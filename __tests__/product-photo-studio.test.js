// Product pictures: who may upload and change them, and what is kept beside
// them (services/productMedia.js, the photos-only product route).

const {
    PRODUCT_PHOTO_RIGHT,
    PRODUCT_PHOTO_WORK,
    isAllowedPhotoMime,
    cleanImageUrls,
    cleanProductMedia,
    requireProductPhotoUploader,
} = require('../services/productMedia');
const productService = require('../services/businessProductService');
const { ALL_KEYS, PERMISSION_KEYS } = require('../config/permissionTemplates');

const res = () => {
    const r = { statusCode: 200, body: null };
    r.status = (code) => { r.statusCode = code; return r; };
    r.json = (body) => { r.body = body; return r; };
    return r;
};

// A prisma stand-in for the queries services/businessActor makes:
//   businesses: [{ id, userId }]            (userId = the owner)
//   employees:  [{ businessProfileId, userId, status, permissions }]
const fakePrisma = ({ businesses = [], employees = [], products = {} } = {}) => {
    const updates = [];
    const findBusiness = (where = {}) => businesses.find((b) => (
        (where.id === undefined || b.id === where.id) && (where.userId === undefined || b.userId === where.userId)
    )) || null;
    return {
        updates,
        businessProfile: {
            findFirst: async ({ where }) => findBusiness(where),
            findUnique: async ({ where }) => findBusiness(where),
        },
        businessEmployee: {
            findFirst: async ({ where }) => {
                const e = employees.find((x) => x.userId === where.userId && (!where.status || x.status === where.status));
                return e ? { ...e, businessProfile: { id: e.businessProfileId } } : null;
            },
            findUnique: async ({ where }) => {
                const k = where.businessProfileId_userId;
                return employees.find((x) => x.businessProfileId === k.businessProfileId && x.userId === k.userId) || null;
            },
        },
        businessProduct: {
            findUnique: async ({ where }) => products[where.id] || null,
            update: async ({ where, data }) => {
                updates.push({ id: where.id, data });
                return { id: where.id, ...data };
            },
        },
    };
};

const BIZ = { id: 'biz-1', userId: 'owner-1' };
const staff = (permissions, status = 'ACTIVE') => ({
    businessProfileId: 'biz-1', userId: 'staff-1', status, permissions, role: 'STAFF',
});

describe('the product-photos right', () => {
    test('is in the catalogue staff rights are granted from, under its own heading', () => {
        expect(ALL_KEYS).toContain(PRODUCT_PHOTO_RIGHT);
        expect(PERMISSION_KEYS.catalogue).toEqual([
            { key: 'products.photos.manage', label: 'Take and edit product photos', module: 'Catalogue' },
        ]);
    });

    test('photo work is open to menu managers, stock managers and photo-only staff', () => {
        expect(PRODUCT_PHOTO_WORK).toEqual(['restaurant.menu.manage', 'retail.manage', 'products.photos.manage']);
    });
});

describe('what may be uploaded', () => {
    test('pictures only', () => {
        for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'IMAGE/JPEG']) {
            expect(isAllowedPhotoMime(mime)).toBe(true);
        }
        for (const mime of ['image/svg+xml', 'image/gif', 'application/pdf', 'text/html', '', undefined]) {
            expect(isAllowedPhotoMime(mime)).toBe(false);
        }
    });
});

describe('imageUrls', () => {
    test('up to ten strings', () => {
        expect(cleanImageUrls(['https://cdn.example/a.jpg'])).toEqual(['https://cdn.example/a.jpg']);
        expect(cleanImageUrls([])).toEqual([]);
        expect(() => cleanImageUrls('https://cdn.example/a.jpg')).toThrow('array of strings');
        expect(() => cleanImageUrls([1])).toThrow('array of strings');
        expect(() => cleanImageUrls(Array(11).fill('https://cdn.example/a.jpg'))).toThrow('max 10');
        expect(() => cleanImageUrls(['https://cdn.example/' + 'a'.repeat(3000)])).toThrow('too long');
    });
});

describe('media', () => {
    test('keeps the cut-out and the edit record, and nothing else', () => {
        expect(cleanProductMedia({
            cutoutUrl: 'https://res.cloudinary.com/x/image/upload/cutout.png',
            studio: { frame: 'square', engine: 'on-device-subject', background: { kind: 'solid', color: 4294967295 } },
            somethingElse: '<script>',
        })).toEqual({
            cutoutUrl: 'https://res.cloudinary.com/x/image/upload/cutout.png',
            studio: { frame: 'square', engine: 'on-device-subject', background: { kind: 'solid', color: 4294967295 } },
        });
    });

    test('null clears it, and an object with nothing useful is the same as null', () => {
        expect(cleanProductMedia(null)).toBeNull();
        expect(cleanProductMedia({})).toBeNull();
        expect(cleanProductMedia({ cutoutUrl: null, studio: null })).toBeNull();
    });

    test('the cut-out must be an https address', () => {
        for (const bad of ['http://cdn.example/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', '/local.png', 7, '']) {
            expect(() => cleanProductMedia({ cutoutUrl: bad })).toThrow('https URL');
        }
    });

    test('the edit record must be a small plain object', () => {
        expect(() => cleanProductMedia('x')).toThrow('must be an object');
        expect(() => cleanProductMedia([])).toThrow('must be an object');
        expect(() => cleanProductMedia({ studio: 'x' })).toThrow('media.studio must be an object');
        expect(() => cleanProductMedia({ studio: [] })).toThrow('media.studio must be an object');
        expect(() => cleanProductMedia({ studio: { blob: 'a'.repeat(5000) } })).toThrow('too large');
        const loop = {};
        loop.self = loop;
        expect(() => cleanProductMedia({ studio: loop })).toThrow('plain data');
    });
});

describe('changing a product\'s pictures', () => {
    const products = { p1: { id: 'p1', businessProfileId: 'biz-1' } };

    test('changes the pictures and the media, and nothing else it is sent', async () => {
        const prisma = fakePrisma({ products });
        await productService.updateProductPhotos(prisma, {
            productId: 'p1',
            businessProfileId: 'biz-1',
            imageUrls: ['https://cdn.example/new.jpg'],
            media: { cutoutUrl: 'https://cdn.example/new-cutout.png', studio: { frame: 'square' } },
            // Not parameters of this call at all: a caller cannot smuggle them in.
            name: 'Renamed',
            priceUsdc: 0.01,
        });
        expect(prisma.updates).toHaveLength(1);
        expect(Object.keys(prisma.updates[0].data).sort()).toEqual(['imageUrls', 'media']);
        expect(prisma.updates[0].data.imageUrls).toEqual(['https://cdn.example/new.jpg']);
        expect(prisma.updates[0].data.media).toEqual({
            cutoutUrl: 'https://cdn.example/new-cutout.png',
            studio: { frame: 'square' },
        });
    });

    test('pictures alone, or media alone, is fine; neither is refused', async () => {
        const prisma = fakePrisma({ products });
        await productService.updateProductPhotos(prisma, {
            productId: 'p1', businessProfileId: 'biz-1', imageUrls: ['https://cdn.example/a.jpg'],
        });
        expect(Object.keys(prisma.updates[0].data)).toEqual(['imageUrls']);
        await expect(productService.updateProductPhotos(prisma, { productId: 'p1', businessProfileId: 'biz-1' }))
            .rejects.toThrow('Send imageUrls, media, or both.');
    });

    test('another business\'s product is refused', async () => {
        const prisma = fakePrisma({ products });
        await expect(productService.updateProductPhotos(prisma, {
            productId: 'p1', businessProfileId: 'biz-2', imageUrls: [],
        })).rejects.toThrow('You do not own this product.');
        await expect(productService.updateProductPhotos(prisma, {
            productId: 'nope', businessProfileId: 'biz-1', imageUrls: [],
        })).rejects.toThrow('Product not found.');
        expect(prisma.updates).toHaveLength(0);
    });

    test('a bad cut-out address is refused before anything is written', async () => {
        const prisma = fakePrisma({ products });
        await expect(productService.updateProductPhotos(prisma, {
            productId: 'p1', businessProfileId: 'biz-1', media: { cutoutUrl: 'http://insecure.example/a.png' },
        })).rejects.toThrow('https URL');
        expect(prisma.updates).toHaveLength(0);
    });
});

describe('the photos-only route', () => {
    const controller = require('../controllers/businessProductController');
    const products = { p1: { id: 'p1', businessProfileId: 'biz-1' } };
    const run = async (prisma, user, body) => {
        const r = res();
        await controller.updateProductPhotos(
            { app: { get: () => prisma }, user, params: { productId: 'p1' }, body },
            r,
        );
        return r;
    };
    const body = {
        imageUrls: ['https://cdn.example/a.jpg'],
        media: { cutoutUrl: 'https://cdn.example/a-cutout.png' },
        priceUsdc: 0.01,
        name: 'Renamed',
    };

    test('someone who acts for no business is refused, and nothing is written', async () => {
        const prisma = fakePrisma({ businesses: [BIZ], products });
        const r = await run(prisma, { id: 'stranger', role: 'USER' }, body);
        expect(r.statusCode).toBe(403);
        expect(prisma.updates).toHaveLength(0);
    });

    test('the owner changes the pictures, and only the pictures', async () => {
        const prisma = fakePrisma({ businesses: [BIZ], products });
        const r = await run(prisma, { id: 'owner-1', role: 'USER' }, body);
        expect(r.statusCode).toBe(200);
        expect(Object.keys(prisma.updates[0].data).sort()).toEqual(['imageUrls', 'media']);
    });

    test('staff given only the product-photos right can do it too', async () => {
        const prisma = fakePrisma({
            businesses: [BIZ], employees: [staff(['products.photos.manage'])], products,
        });
        const r = await run(prisma, { id: 'staff-1', role: 'USER' }, body);
        expect(r.statusCode).toBe(200);
        expect(Object.keys(prisma.updates[0].data).sort()).toEqual(['imageUrls', 'media']);
    });

    test('staff with other rights, or no longer active, cannot', async () => {
        for (const employee of [
            staff(['shifts.view', 'reviews.respond']),
            staff(['products.photos.manage'], 'SUSPENDED'),
            staff(['products.photos.manage'], 'TERMINATED'),
        ]) {
            const prisma = fakePrisma({ businesses: [BIZ], employees: [employee], products });
            const r = await run(prisma, { id: 'staff-1', role: 'USER' }, body);
            expect(r.statusCode).toBe(403);
            expect(prisma.updates).toHaveLength(0);
        }
    });

    test('photo-only staff cannot use the full product update to change a price', async () => {
        const prisma = fakePrisma({
            businesses: [BIZ], employees: [staff(['products.photos.manage'])], products,
        });
        const r = res();
        await controller.updateProduct(
            { app: { get: () => prisma }, user: { id: 'staff-1', role: 'USER' }, params: { productId: 'p1' }, body },
            r,
        );
        expect(r.statusCode).toBe(403);
        expect(prisma.updates).toHaveLength(0);
    });
});

describe('uploading: who is let in before the file is read', () => {
    const call = async ({ folder, prisma, user = { id: 'u1', role: 'USER' } }) => {
        const r = res();
        let passed = false;
        await requireProductPhotoUploader(
            { query: folder ? { folder } : {}, user, app: { get: () => prisma } },
            r,
            () => { passed = true; },
        );
        return { r, passed };
    };

    test('a signed-in user with no business cannot upload product pictures', async () => {
        for (const folder of [undefined, 'products', 'anything-else']) {
            const { r, passed } = await call({ folder, prisma: fakePrisma({ businesses: [BIZ] }) });
            expect(passed).toBe(false);
            expect(r.statusCode).toBe(403);
        }
    });

    test('the owner can, and so can staff holding the photo right', async () => {
        const owner = await call({
            folder: 'products', prisma: fakePrisma({ businesses: [BIZ] }), user: { id: 'owner-1', role: 'USER' },
        });
        expect(owner.passed).toBe(true);
        const photographer = await call({
            prisma: fakePrisma({ businesses: [BIZ], employees: [staff(['products.photos.manage'])] }),
            user: { id: 'staff-1', role: 'USER' },
        });
        expect(photographer.passed).toBe(true);
    });

    test('staff without it cannot', async () => {
        const { r, passed } = await call({
            prisma: fakePrisma({ businesses: [BIZ], employees: [staff(['shifts.view'])] }),
            user: { id: 'staff-1', role: 'USER' },
        });
        expect(passed).toBe(false);
        expect(r.statusCode).toBe(403);
    });

    test('logos and KYB papers stay open: they are uploaded while registering', async () => {
        for (const folder of ['logos', 'kyb']) {
            const { passed } = await call({ folder, prisma: fakePrisma() });
            expect(passed).toBe(true);
        }
    });

    test('a failure while checking refuses the upload rather than letting it through', async () => {
        const down = async () => { throw new Error('db down'); };
        const broken = {
            businessProfile: { findUnique: down, findFirst: down },
            businessEmployee: { findUnique: down, findFirst: down },
        };
        const { r, passed } = await call({ folder: 'products', prisma: broken });
        expect(passed).toBe(false);
        expect(r.statusCode).toBe(500);
    });
});
