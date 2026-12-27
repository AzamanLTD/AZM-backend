// Product pictures: who may upload and change them, and what is kept beside
// them (services/productMedia.js, the photos-only product route).

const {
    PRODUCT_PHOTO_RIGHT,
    PRODUCT_PHOTO_WORK,
    isAllowedPhotoMime,
    cleanImageUrls,
    cleanProductMedia,
    pictureFolder,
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
    test('pictures only: GIF yes (the app sends .gif as image/gif), SVG no', () => {
        for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'IMAGE/JPEG', 'Image/GIF']) {
            expect(isAllowedPhotoMime(mime)).toBe(true);
        }
        for (const mime of ['image/svg+xml', 'application/pdf', 'text/html', 'image/x-icon', '', undefined]) {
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

    test('https addresses only: javascript:, data:, http and bare paths are refused', () => {
        for (const bad of [
            'javascript:alert(1)',
            'JAVASCRIPT:alert(1)',
            'data:image/png;base64,AAAA',
            'http://cdn.example/a.jpg',
            'ftp://cdn.example/a.jpg',
            '//cdn.example/a.jpg',
            '/uploads/a.jpg',
            'a.jpg',
            '',
        ]) {
            expect(() => cleanImageUrls(['https://cdn.example/ok.jpg', bad])).toThrow('Each image URL must be an https:// address.');
        }
        expect(cleanImageUrls(['HTTPS://res.cloudinary.com/x/image/upload/a.jpg']))
            .toEqual(['HTTPS://res.cloudinary.com/x/image/upload/a.jpg']);
    });

    describe('stored addresses pass; new ones must be https (localhost http outside production)', () => {
        const OLD = 'http://old-host.example/jollof.jpg';
        const stored = new Set([OLD, 'uploads/legacy.jpg']);
        const inEnv = (env, fn) => {
            const before = process.env.NODE_ENV;
            process.env.NODE_ENV = env;
            try { return fn(); } finally { process.env.NODE_ENV = before; }
        };
        // The same for an async call: the environment holds until it settles.
        const inEnvAsync = async (env, fn) => {
            const before = process.env.NODE_ENV;
            process.env.NODE_ENV = env;
            try { return await fn(); } finally { process.env.NODE_ENV = before; }
        };

        test('an address the product already holds passes unchanged, http or a bare path', () => {
            for (const env of ['production', 'test']) {
                inEnv(env, () => {
                    expect(cleanImageUrls([OLD, 'https://cdn.example/new.jpg'], { stored })).toEqual([OLD, 'https://cdn.example/new.jpg']);
                    expect(cleanImageUrls(['uploads/legacy.jpg'], { stored })).toEqual(['uploads/legacy.jpg']);
                    expect(cleanProductMedia({ cutoutUrl: OLD }, { stored })).toEqual({ cutoutUrl: OLD });
                });
            }
        });

        test('a new http address is refused in production, localhost included', () => {
            inEnv('production', () => {
                for (const bad of ['http://new-host.example/a.jpg', 'http://localhost:3000/uploads/products/a.jpg', 'http://127.0.0.1:3000/uploads/a.jpg']) {
                    expect(() => cleanImageUrls([bad], { stored })).toThrow('Each image URL must be an https:// address.');
                    expect(() => cleanProductMedia({ cutoutUrl: bad }, { stored })).toThrow('https URL');
                }
            });
        });

        test('outside production, http://localhost and http://127.0.0.1 are accepted (the local upload fallback)', () => {
            inEnv('development', () => {
                const local = ['http://localhost:3000/uploads/business/products/a.jpg', 'http://127.0.0.1:3000/uploads/a.jpg'];
                expect(cleanImageUrls(local)).toEqual(local);
                expect(cleanProductMedia({ cutoutUrl: local[0] })).toEqual({ cutoutUrl: local[0] });
                for (const bad of ['http://new-host.example/a.jpg', 'http://localhost.evil.example/a.jpg', 'http://10.0.0.5/a.jpg']) {
                    expect(() => cleanImageUrls([bad])).toThrow('https:// address');
                }
            });
        });

        test('javascript:, data: and other schemes are refused everywhere, even when stored', () => {
            const dangerous = ['javascript:alert(1)', 'java\tscript:alert(1)', ' JavaScript:alert(1)', 'data:image/png;base64,AAAA', 'vbscript:x', 'file:///etc/passwd'];
            const storedBad = new Set(dangerous);
            for (const env of ['production', 'development']) {
                inEnv(env, () => {
                    for (const bad of dangerous) {
                        expect(() => cleanImageUrls([bad], { stored: storedBad })).toThrow('https:// address');
                        expect(() => cleanProductMedia({ cutoutUrl: bad }, { stored: storedBad })).toThrow('https URL');
                    }
                });
            }
        });

        test('storedPictureUrls reads the product\'s imageUrls and its cut-out', () => {
            const { storedPictureUrls } = require('../services/productMedia');
            expect([...storedPictureUrls({ imageUrls: [OLD, 7], media: { cutoutUrl: 'http://old/c.png', studio: {} } })])
                .toEqual([OLD, 'http://old/c.png']);
            expect([...storedPictureUrls(null)]).toEqual([]);
            expect([...storedPictureUrls({ imageUrls: null, media: null })]).toEqual([]);
        });

        test('a full update that sends the stored http picture back with a new price is accepted', async () => {
            const prisma = fakePrisma({
                products: { p1: { id: 'p1', businessProfileId: 'biz-1', name: 'Jollof', imageUrls: [OLD], media: null, businessProfile: { businessName: 'B' } } },
            });
            await inEnvAsync('production', () => productService.updateProduct(prisma, {
                productId: 'p1', businessProfileId: 'biz-1', updates: { name: 'Jollof', priceUsdc: 3, imageUrls: [OLD] },
            }));
            expect(prisma.updates).toHaveLength(1);
            expect(prisma.updates[0].data).toMatchObject({ priceUsdc: 3, imageUrls: [OLD] });
        });

        test('the same update adding a new http picture (even localhost) is refused in production, and nothing is written', async () => {
            const prisma = fakePrisma({
                products: { p1: { id: 'p1', businessProfileId: 'biz-1', name: 'Jollof', imageUrls: [OLD], media: null, businessProfile: { businessName: 'B' } } },
            });
            await expect(inEnvAsync('production', () => productService.updateProduct(prisma, {
                productId: 'p1', businessProfileId: 'biz-1', updates: { priceUsdc: 3, imageUrls: [OLD, 'http://localhost:3000/uploads/b.jpg'] },
            }))).rejects.toThrow('Each image URL must be an https:// address.');
            expect(prisma.updates).toHaveLength(0);
        });
    });

    test('the full product create and update refuse them the same way, before anything is written', async () => {
        const prisma = fakePrisma({
            businesses: [BIZ],
            products: { p1: { id: 'p1', businessProfileId: 'biz-1', businessProfile: { businessName: 'B' } } },
        });
        await expect(productService.updateProduct(prisma, {
            productId: 'p1', businessProfileId: 'biz-1', updates: { imageUrls: ['javascript:alert(1)'] },
        })).rejects.toThrow('https:// address');
        await expect(productService.createProduct(prisma, {
            businessProfileId: 'biz-1', name: 'Jollof', priceUsdc: 2, imageUrls: ['data:image/png;base64,AAAA'],
        })).rejects.toThrow('https:// address');
        expect(prisma.updates).toHaveLength(0);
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

    test('a hidden product (isActive false, the owner\'s hide switch) can still have its photos changed', async () => {
        const prisma = fakePrisma({ products: { hidden: { id: 'hidden', businessProfileId: 'biz-1', isActive: false } } });
        await productService.updateProductPhotos(prisma, {
            productId: 'hidden', businessProfileId: 'biz-1', imageUrls: ['https://cdn.example/a.jpg'],
        });
        expect(prisma.updates).toEqual([{ id: 'hidden', data: { imageUrls: ['https://cdn.example/a.jpg'] } }]);
    });

    test('the photos route keeps a stored http picture and refuses a new one in production', async () => {
        const OLD = 'http://old-host.example/jollof.jpg';
        const before = process.env.NODE_ENV;
        process.env.NODE_ENV = 'production';
        try {
            const prisma = fakePrisma({ products: { p1: { id: 'p1', businessProfileId: 'biz-1', imageUrls: [OLD], media: null } } });
            await productService.updateProductPhotos(prisma, {
                productId: 'p1', businessProfileId: 'biz-1', imageUrls: ['https://cdn.example/new.jpg', OLD],
            });
            expect(prisma.updates[0].data.imageUrls).toEqual(['https://cdn.example/new.jpg', OLD]);
            await expect(productService.updateProductPhotos(prisma, {
                productId: 'p1', businessProfileId: 'biz-1', imageUrls: ['http://new-host.example/b.jpg'],
            })).rejects.toThrow('https:// address');
            expect(prisma.updates).toHaveLength(1);
        } finally {
            process.env.NODE_ENV = before;
        }
    });
});

describe('what photo-only staff are sent, and what the public is sent', () => {
    const {
        isPhotoOnlyActor, photoWorkView, publicProductView, PRODUCT_FULL_READ,
    } = require('../services/productMedia');

    test('photo-only means the photo right and no menu or retail right; owners and admins never are', () => {
        expect(PRODUCT_FULL_READ).toEqual(['restaurant.menu.view', 'restaurant.menu.manage', 'retail.view', 'retail.manage']);
        expect(isPhotoOnlyActor({ permissions: ['products.photos.manage'] })).toBe(true);
        expect(isPhotoOnlyActor({ permissions: ['products.photos.manage', 'shifts.view'] })).toBe(true);
        for (const right of PRODUCT_FULL_READ) {
            expect(isPhotoOnlyActor({ permissions: ['products.photos.manage', right] })).toBe(false);
        }
        expect(isPhotoOnlyActor({ isOwner: true, permissions: ['*'] })).toBe(false);
        expect(isPhotoOnlyActor({ isAdmin: true, permissions: ['*'] })).toBe(false);
        expect(isPhotoOnlyActor({ isAdmin: true, permissions: [] })).toBe(false);
        expect(isPhotoOnlyActor(null)).toBe(false);
    });

    test('photo work gets id, name, category, pictures, media and active state, nothing commercial', () => {
        const row = {
            id: 'p1', businessProfileId: 'biz-1', name: 'Jollof', category: 'FOOD_BEVERAGE', isActive: true,
            imageUrls: ['https://cdn.example/a.jpg'], media: { cutoutUrl: 'https://cdn.example/c.png', studio: { frame: 'square' } },
            priceUsdc: '2.5', priceGhs: '30.00', costPrice: '1.1', supplierId: 'sup-1', stockQty: 40, lowStockThreshold: 5,
            sku: 'SKU1', barcode: '123', totalOrders: 9, totalRevenue: '22.5', variants: [], modifierGroups: [],
        };
        expect(photoWorkView(row)).toEqual({
            id: 'p1', name: 'Jollof', category: 'FOOD_BEVERAGE', isActive: true,
            imageUrls: ['https://cdn.example/a.jpg'], media: { cutoutUrl: 'https://cdn.example/c.png', studio: { frame: 'square' } },
        });
        expect(photoWorkView({ id: 'p2', name: 'Bare', isActive: false })).toEqual({
            id: 'p2', name: 'Bare', category: null, imageUrls: [], media: null, isActive: false,
        });
    });

    test('the public view leaves out cost, supplier and media.studio; keeps the cut-out and stock', () => {
        const { PUBLIC_HIDDEN_FIELDS } = require('../services/productMedia');
        // sizeStock: how many of each size is the shop's own figure, like stock levels;
        // the public hears "only 2 left" or "sold out" per size (stockBySize).
        expect(PUBLIC_HIDDEN_FIELDS).toEqual(['costPrice', 'costPriceGhs', 'supplierId', 'totalRevenue', 'lowStockThreshold', 'sizeStock']);
        const row = {
            id: 'p1', priceUsdc: '2.5', costPrice: '1', supplierId: 'sup-1', stockQty: 3,
            totalRevenue: '22.5', lowStockThreshold: 5, sku: 'SKU-1', barcode: '123',
            media: { cutoutUrl: 'https://cdn.example/c.png', studio: { frame: 'square' } },
        };
        expect(publicProductView(row)).toEqual({
            id: 'p1', priceUsdc: '2.5', stockQty: 3, sku: 'SKU-1', barcode: '123',
            media: { cutoutUrl: 'https://cdn.example/c.png' },
        });
        // The row itself is not changed.
        expect(row).toMatchObject({ costPrice: '1', supplierId: 'sup-1', media: { studio: { frame: 'square' } } });
        expect(publicProductView({ id: 'p2', media: { studio: { frame: 'square' } } })).toEqual({ id: 'p2', media: null });
        expect(publicProductView({ id: 'p3', media: null, costPrice: null })).toEqual({ id: 'p3', media: null });
        expect(publicProductView({ id: 'p4' })).toEqual({ id: 'p4' });
        expect(publicProductView(null)).toBeNull();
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
        const req = { method: 'POST', query: folder ? { folder } : {}, user, app: { get: () => prisma } };
        await requireProductPhotoUploader(req, r, () => { passed = true; });
        return { r, passed, req };
    };

    test('sets nothing on the request for later (no leftover business id)', async () => {
        const { passed, req } = await call({
            folder: 'products', prisma: fakePrisma({ businesses: [BIZ] }), user: { id: 'owner-1', role: 'USER' },
        });
        expect(passed).toBe(true);
        expect(Object.keys(req).sort()).toEqual(['app', 'method', 'query', 'user']);
    });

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

    test('each gallery asks for the right of the page that saves it', async () => {
        const asStaff = (folder, permissions) => call({
            folder,
            prisma: fakePrisma({ businesses: [BIZ], employees: [staff(permissions)] }),
            user: { id: 'staff-1', role: 'USER' },
        });
        const kinds = {
            rooms: ['hotel.rooms.manage'],
            vehicles: ['transit.fleet.manage'],
            branches: ['locations.manage'],
            adverts: ['marketing.publish'],
            showcase: ['marketing.publish', 'showcase.manage', 'storefront.manage'],
        };
        for (const [folder, rights] of Object.entries(kinds)) {
            for (const right of rights) expect((await asStaff(folder, [right])).passed).toBe(true);
            const refused = await asStaff(folder, ['products.photos.manage']);
            expect(refused.passed).toBe(false);
            expect(refused.r.statusCode).toBe(403);
            expect(refused.r.body.message).toMatch(/not allowed to add .* pictures/);
            expect(pictureFolder(folder)).toBe(`business/${folder}`);
        }
    });

    test.each(['restaurant.menu.manage', 'retail.manage'])(
        '%s can add product pictures without gaining other gallery rights', async (right) => {
            const options = {
                prisma: fakePrisma({ businesses: [BIZ], employees: [staff([right])] }),
                user: { id: 'staff-1', role: 'USER' },
            };
            expect((await call({ ...options, folder: 'products' })).passed).toBe(true);
            for (const folder of ['rooms', 'vehicles', 'branches']) {
                const { r, passed } = await call({ ...options, folder });
                expect(passed).toBe(false);
                expect(r.statusCode).toBe(403);
            }
        },
    );

    test('a folder nobody knows is kept with the products', () => {
        for (const name of [undefined, 'anything', '../kyb', 'constructor', ['kyb']]) {
            expect(pictureFolder(name)).toBe('business/products');
        }
        expect(pictureFolder('kyb')).toBe('business/kyb');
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
