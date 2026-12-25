// =============================================================================
// Product photos through the real routes: the review of PR #417.
//
//   - POST /api/business/upload/image (src/routes/index.js
//     mountBusinessImageUpload): who may upload is checked before the file is
//     read; pictures only, GIF included, SVG refused with 415; an admin looking
//     in may upload, and the change is logged.
//   - POST /api/chat/business-upload, a copy of that upload that checked only
//     sign-in, is closed (410) without reading the file.
//   - PATCH /api/business/products/:id/photos: an admin looking in is
//     answered; photo-only staff get back only what photo work needs; a
//     deleted product is refused; image addresses must be https.
//   - GET /api/business/products: photo-only staff get the same narrow view.
//   - Public product reads leave out media.studio.
//
// The real middleware, routers and controllers run; Prisma and Cloudinary
// are stand-ins.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({
    uploadToCloudinary: jest.fn(async (file, folder) => ({ url: `https://res.cloudinary.com/demo/${folder}/${file.originalname}` })),
    deleteFromCloudinary: jest.fn(),
    IS_CONFIGURED: true,
    canKeepPrivately: () => true,
    storePrivately: jest.fn(async (_bytes, { resourceType }) => ({ resourceType, format: 'gif' })),
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const logger = require('../src/config/logger');
const { uploadToCloudinary, storePrivately } = require('../services/cloudinaryService');
const registry = require('../src/routes/index');
const chatUploads = require('../routes/chatUploadRoutesExtended');

const ADMIN = 8001;
const OWNER = 8002;
const PHOTOGRAPHER = 8003;  // staff holding only products.photos.manage
const STOCK_CLERK = 8004;   // staff holding retail.view and the photo right
const CUSTOMER = 8005;      // signed in, no business
const BIZ = 'biz-photos';
const BIZ_ID = 'BIZ-000000777';

// Every multer read of the upload is recorded, so a test can tell whether the
// file was read, and whether that came after the rights check.
let events = [];
const realSingle = chatUploads.imageUpload.single.bind(chatUploads.imageUpload);
jest.spyOn(chatUploads.imageUpload, 'single').mockImplementation((field) => {
    const read = realSingle(field);
    return (req, res, next) => { events.push('file-read'); return read(req, res, next); };
});

const PHOTO_FIELDS = ['category', 'id', 'imageUrls', 'isActive', 'media', 'name'];
const STUDIO = { frame: 'square', engine: 'on-device-subject' };

const product = (over = {}) => ({
    id: 'p1', businessProfileId: BIZ, name: 'Jollof', slug: 'jollof', description: 'Spicy', category: 'FOOD_BEVERAGE',
    priceUsdc: '2.50000000', costPrice: '1.10000000', costPriceGhs: '13.20', supplierId: 'sup-1', stockQty: 40, lowStockThreshold: 5,
    sku: 'SKU-1', barcode: '123', totalOrders: 9, totalRevenue: '22.5', isActive: true, isAvailable: true,
    imageUrls: ['https://cdn.example/a.jpg'],
    media: { cutoutUrl: 'https://cdn.example/a-cutout.png', studio: STUDIO },
    variants: null, modifierGroups: null, tags: [], catalogSectionId: null, locationId: null,
    ...over,
});

function stand({ assignment = null, isTesting = false, products = [product(), product({ id: 'p2', name: 'Waakye', catalogSectionId: 's1' })] } = {}) {
    events = [];
    const writes = [];
    const rows = new Map(products.map((p) => [p.id, { ...p }]));
    const business = {
        id: BIZ, userId: OWNER, bizId: BIZ_ID, businessName: 'Photo Kitchen', category: 'FOOD_BEVERAGE',
        kybStatus: 'VERIFIED', isVerified: true, isSuspended: false, isTesting, businessMeta: {},
        createdAt: new Date('2026-01-01'),
    };
    const roles = { [ADMIN]: 'ADMIN', [OWNER]: 'USER', [PHOTOGRAPHER]: 'USER', [STOCK_CLERK]: 'USER', [CUSTOMER]: 'USER' };
    const staff = { [PHOTOGRAPHER]: ['products.photos.manage'], [STOCK_CLERK]: ['retail.view', 'products.photos.manage'] };

    const pick = (row, select) => (select
        ? Object.fromEntries(Object.keys(select).filter((k) => select[k] && k in row).map((k) => [k, row[k]]))
        : row);
    const matchBusiness = (where = {}) => Object.entries(where).every(([k, v]) => business[k] === v);
    const findBusiness = async (args = {}) => {
        events.push('rights');
        if (!matchBusiness(args.where)) return null;
        const out = pick(business, args.select);
        if (args.select && args.select.products) out.products = [...rows.values()].filter((p) => p.isActive && p.isAvailable);
        if (args.select && args.select.locations) out.locations = [];
        if (args.select && args.select.hotelRooms) out.hotelRooms = [];
        return out;
    };
    const productMatches = (p, where = {}) => (where.businessProfileId === undefined || p.businessProfileId === where.businessProfileId)
        && (where.isActive === undefined || p.isActive === where.isActive)
        && (where.isAvailable === undefined || p.isAvailable === where.isAvailable)
        && (where.catalogSectionId === undefined || p.catalogSectionId === where.catalogSectionId);

    const table = (overrides = {}) => new Proxy(overrides, {
        get: (target, method) => {
            if (method in target) return target[method];
            if (typeof method !== 'string') return undefined;
            return async () => {
                if (method === 'findMany' || method === 'groupBy') return [];
                if (method === 'count') return 0;
                return null;
            };
        },
    });
    const tables = {
        user: table({
            findUnique: async ({ where } = {}) => (roles[where.id]
                ? { id: where.id, role: roles[where.id], tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false, createdAt: new Date('2025-01-01') }
                : null),
        }),
        adminRoleAssignment: table({
            findUnique: async ({ where } = {}) => {
                events.push('rights');
                return where.userId === ADMIN && assignment ? { userId: ADMIN, role: assignment, assignedAt: new Date('2026-01-01') } : null;
            },
        }),
        businessProfile: table({ findUnique: findBusiness, findFirst: findBusiness }),
        businessEmployee: table({
            findFirst: async ({ where } = {}) => {
                events.push('rights');
                return staff[where.userId] ? { businessProfileId: BIZ, businessProfile: { id: BIZ } } : null;
            },
            findUnique: async ({ where } = {}) => {
                events.push('rights');
                const k = where.businessProfileId_userId;
                return k.businessProfileId === BIZ && staff[k.userId]
                    ? { permissions: staff[k.userId], status: 'ACTIVE', role: 'STAFF' }
                    : null;
            },
        }),
        businessProduct: table({
            findUnique: async ({ where, select, include } = {}) => {
                const row = rows.get(where.id);
                if (!row) return null;
                const out = pick({ ...row }, select);
                if (include && include.businessProfile) out.businessProfile = pick(business, include.businessProfile.select);
                return out;
            },
            findMany: async ({ where } = {}) => [...rows.values()].filter((p) => productMatches(p, where)).map((p) => ({ ...p })),
            update: async ({ where, data }) => {
                writes.push({ id: where.id, data });
                const next = { ...rows.get(where.id), ...data };
                rows.set(where.id, next);
                return { ...next };
            },
        }),
        catalogSection: table({
            findMany: async () => [{
                id: 's1', name: 'Mains', businessProfileId: BIZ,
                products: [...rows.values()].filter((p) => p.catalogSectionId === 's1').map((p) => ({ ...p })),
            }],
        }),
    };
    const prisma = new Proxy(tables, {
        get: (target, key) => {
            if (key in target) return target[key];
            if (key === '$transaction') return async (fn) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn));
            if (typeof key !== 'string' || key === 'then' || key.startsWith('$')) return undefined;
            target[key] = table();
            return target[key];
        },
    });

    const app = express();
    app.set('prisma', prisma);
    app.use(express.json());
    // In src/routes/index.js order: the admin scope ahead of everything, the
    // business router, the chat upload router, then the business upload.
    app.use(require('../middleware/adminBusinessScope').adminBusinessScope);
    app.use('/api/business', require('../routes/businessRoutes'));
    app.use('/api/marketplace', require('../routes/marketplaceRoutes'));
    app.use('/api/chat', chatUploads);
    registry.mountBusinessImageUpload(app, { generalLimiter: (req, res, next) => next() });
    return { app, writes, rows };
}

const token = (id) => `Bearer ${jwt.sign({ id, role: roleOf(id), tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const roleOf = (id) => (id === ADMIN ? 'ADMIN' : 'USER');
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

const upload = (app, { as, folder, file = JPEG, name = 'a.jpg', type = 'image/jpeg', scope, url = '/api/business/upload/image' }) => {
    let call = request(app).post(folder ? `${url}?folder=${folder}` : url);
    if (as) call = call.set('Authorization', token(as));
    if (scope) call = call.set('x-admin-business-id', scope);
    return call.attach('file', file, { filename: name, contentType: type });
};

const impersonationLogs = () => logger.warn.mock.calls.filter((c) => c[1] === '[businessActor] admin impersonation mutation');

beforeEach(() => {
    uploadToCloudinary.mockClear();
    logger.warn.mockClear();
});

describe('POST /api/business/upload/image: rights before the file', () => {
    test('a signed-in customer with no business is refused, and the file is never read', async () => {
        for (const folder of [undefined, 'products']) {
            const { app } = stand();
            const res = await upload(app, { as: CUSTOMER, folder });
            expect(res.status).toBe(403);
            expect(res.body.message).toBe('You are not allowed to upload product photos for a business.');
            expect(events).not.toContain('file-read');
        }
        expect(uploadToCloudinary).not.toHaveBeenCalled();
    });

    test('for the owner, every rights query is made before the file is read', async () => {
        const { app } = stand();
        const res = await upload(app, { as: OWNER, folder: 'products' });
        expect(res.status).toBe(200);
        expect(events).toContain('rights');
        expect(events.filter((e) => e === 'file-read')).toHaveLength(1);
        expect(events.lastIndexOf('rights')).toBeLessThan(events.indexOf('file-read'));
        expect(uploadToCloudinary).toHaveBeenCalledWith(expect.objectContaining({ originalname: 'a.jpg' }), 'business/products');
    });

    test('staff holding only the photo right may upload a product picture', async () => {
        const { app } = stand();
        const res = await upload(app, { as: PHOTOGRAPHER });
        expect(res.status).toBe(200);
        expect(res.body.url).toBe('https://res.cloudinary.com/demo/business/products/a.jpg');
    });

    test('a product picture is answered with its size and colour, unknown when the file says nothing', async () => {
        const { app } = stand();
        const picture = await require('sharp')({ create: { width: 40, height: 50, channels: 3, background: '#336699' } }).png().toBuffer();
        const known = await upload(app, { as: OWNER, folder: 'products', file: picture, name: 'a.png', type: 'image/png' });
        expect(known.body).toMatchObject({ success: true, width: 40, height: 50, color: '#336699' });
        // A few bytes that are no picture: the upload still works, and nothing is made up.
        const unknown = await upload(app, { as: OWNER, folder: 'products' });
        expect(unknown.status).toBe(200);
        expect(unknown.body).toMatchObject({ width: null, height: null, color: null });
        const logo = await upload(app, { as: CUSTOMER, folder: 'logos', file: picture, name: 'a.png', type: 'image/png' });
        expect('width' in logo.body).toBe(false);
    });

    test('a GIF is accepted, for product pictures, logos and KYB papers', async () => {
        const { app } = stand();
        const cases = [
            { as: OWNER, folder: 'products', expected: 'business/products' },
            { as: CUSTOMER, folder: 'logos', expected: 'business/logos' },
        ];
        for (const { as, folder, expected } of cases) {
            const res = await upload(app, { as, folder, file: GIF, name: 'logo.gif', type: 'image/gif' });
            expect([folder, res.status, res.body.mimeType]).toEqual([folder, 200, 'image/gif']);
            expect(uploadToCloudinary).toHaveBeenLastCalledWith(expect.objectContaining({ mimetype: 'image/gif' }), expected);
        }
        // A paper no longer goes to the public pictures: it is read, cleaned and
        // kept privately, and the answer is its name, not an address.
        uploadToCloudinary.mockClear();
        const real = await require('sharp')({ create: { width: 4, height: 4, channels: 3, background: '#336699' } }).gif().toBuffer();
        const paper = await upload(app, { as: CUSTOMER, folder: 'kyb', file: real, name: 'paper.gif', type: 'image/gif' });
        expect([paper.status, paper.body.mimeType]).toEqual([200, 'image/gif']);
        expect(paper.body.url).toMatch(new RegExp(`^paper:image:gif:azaman/private/${CUSTOMER}/`));
        expect(storePrivately).toHaveBeenCalledTimes(1);
        expect(uploadToCloudinary).not.toHaveBeenCalled();
    });

    test('an SVG is refused with 415 and never sent to Cloudinary, whatever the folder', async () => {
        const { app } = stand();
        for (const [as, folder] of [[OWNER, 'products'], [CUSTOMER, 'logos'], [CUSTOMER, 'kyb']]) {
            const res = await upload(app, { as, folder, file: SVG, name: 'x.svg', type: 'image/svg+xml' });
            expect([folder, res.status]).toEqual([folder, 415]);
            expect(res.body.message).toBe('Upload a JPEG, PNG, WebP, GIF or HEIC picture.');
        }
        expect(uploadToCloudinary).not.toHaveBeenCalled();
    });

    test('an admin with full access may not upload for a business that is not a testing one', async () => {
        const { app } = stand({ assignment: null });
        const res = await upload(app, { as: ADMIN, scope: BIZ });
        expect(res.status).toBe(403);
        expect(events).not.toContain('file-read');
        expect(uploadToCloudinary).not.toHaveBeenCalled();
    });

    test('an admin (full access) may upload for a testing business, and the change is logged', async () => {
        const { app } = stand({ assignment: null, isTesting: true });
        const res = await upload(app, { as: ADMIN, scope: BIZ });
        expect(res.status).toBe(200);
        expect(impersonationLogs()).toHaveLength(1);
        expect(impersonationLogs()[0][0]).toMatchObject({ adminUserId: ADMIN, businessProfileId: BIZ, method: 'POST' });
    });

    test('a read-only admin looking in is refused, before the file is read', async () => {
        const { app } = stand({ assignment: 'READ_ONLY_ADMIN' });
        const res = await upload(app, { as: ADMIN, scope: BIZ });
        expect(res.status).toBe(403);
        expect(events).not.toContain('file-read');
        expect(uploadToCloudinary).not.toHaveBeenCalled();
    });
});

describe('POST /api/chat/business-upload is closed', () => {
    test.each([
        ['a signed-in customer', CUSTOMER],
        ['the owner', OWNER],
        ['someone not signed in', null],
    ])('%s gets 410, and nothing is read or uploaded', async (_who, as) => {
        const { app } = stand();
        const res = await upload(app, { as, url: '/api/chat/business-upload' });
        expect(res.status).toBe(410);
        expect(res.body).toEqual({
            success: false,
            message: 'This upload address is closed. Upload business pictures to /api/business/upload/image.',
        });
        expect(events).not.toContain('file-read');
        expect(uploadToCloudinary).not.toHaveBeenCalled();
    });
});

describe('PATCH /api/business/products/:id/photos', () => {
    const body = {
        imageUrls: ['https://cdn.example/new.jpg'],
        media: { cutoutUrl: 'https://cdn.example/new-cutout.png', studio: { frame: 'portrait' } },
        priceUsdc: 0.01,
    };
    const patch = (app, as, { id = 'p1', send = body, scope } = {}) => {
        const call = request(app).patch(`/api/business/products/${id}/photos`).set('Authorization', token(as));
        return (scope ? call.set('x-admin-business-id', scope) : call).send(send);
    };

    test('an admin with full access changes nothing in a business that is not a testing one', async () => {
        const { app, writes } = stand({ assignment: 'SUPER_ADMIN' });
        const res = await patch(app, ADMIN, { scope: BIZ });
        expect(res.status).toBe(403);
        expect(writes).toHaveLength(0);
    });

    test('an admin (full access) changes the pictures of a testing business, and the change is logged', async () => {
        const { app, writes } = stand({ assignment: 'SUPER_ADMIN', isTesting: true });
        const res = await patch(app, ADMIN, { scope: BIZ });
        expect(res.status).toBe(200);
        expect(writes).toHaveLength(1);
        expect(Object.keys(writes[0].data).sort()).toEqual(['imageUrls', 'media']);
        expect(impersonationLogs()).toHaveLength(1);
        expect(impersonationLogs()[0][0]).toMatchObject({ adminUserId: ADMIN, businessProfileId: BIZ, method: 'PATCH' });
        // An admin is not photo-only staff: the whole row comes back.
        expect(res.body.product.costPrice).toBe('1.10000000');
    });

    test('a read-only admin looking in changes nothing', async () => {
        const { app, writes } = stand({ assignment: 'READ_ONLY_ADMIN' });
        const res = await patch(app, ADMIN, { scope: BIZ });
        expect(res.status).toBe(403);
        expect(writes).toHaveLength(0);
    });

    test('photo-only staff get back only what photo work needs', async () => {
        const { app, writes } = stand();
        const res = await patch(app, PHOTOGRAPHER);
        expect(res.status).toBe(200);
        expect(writes).toHaveLength(1);
        expect(Object.keys(res.body.product).sort()).toEqual(PHOTO_FIELDS);
        expect(res.body.product).toEqual({
            id: 'p1', name: 'Jollof', category: 'FOOD_BEVERAGE', isActive: true,
            imageUrls: ['https://cdn.example/new.jpg'],
            media: { cutoutUrl: 'https://cdn.example/new-cutout.png', studio: { frame: 'portrait' } },
        });
    });

    test('the owner and staff with a product right get the whole row', async () => {
        for (const as of [OWNER, STOCK_CLERK]) {
            const { app } = stand();
            const res = await patch(app, as);
            expect([as, res.status]).toEqual([as, 200]);
            expect(res.body.product).toMatchObject({ costPrice: '1.10000000', supplierId: 'sup-1', stockQty: 40, priceUsdc: '2.50000000' });
        }
    });

    test('a hidden product (isActive false, the owner\'s hide switch) is photo work like any other', async () => {
        for (const as of [OWNER, PHOTOGRAPHER]) {
            const { app, writes } = stand({ products: [product({ isActive: false })] });
            const res = await patch(app, as);
            expect([as, res.status]).toEqual([as, 200]);
            expect(writes).toHaveLength(1);
            expect(res.body.product.isActive).toBe(false);
        }
    });

    test('image addresses must be https: javascript: and data: are refused with a clear message', async () => {
        for (const bad of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'http://cdn.example/a.jpg']) {
            const { app, writes } = stand();
            const res = await patch(app, PHOTOGRAPHER, { send: { imageUrls: [bad] } });
            expect([bad, res.status]).toEqual([bad, 400]);
            expect(res.body.message).toBe('Each image URL must be an https:// address.');
            expect(writes).toHaveLength(0);
        }
    });

    test('the full product update refuses them too', async () => {
        const { app, writes } = stand();
        const res = await request(app).patch('/api/business/products/p1').set('Authorization', token(OWNER))
            .send({ imageUrls: ['javascript:alert(1)'] });
        expect(res.status).toBe(400);
        expect(res.body.message).toBe('Each image URL must be an https:// address.');
        expect(writes).toHaveLength(0);
    });

    describe('a product whose stored picture is an older http address', () => {
        const OLD = 'http://old-host.example/jollof.jpg';
        const withEnv = async (env, fn) => {
            const before = process.env.NODE_ENV;
            process.env.NODE_ENV = env;
            try { return await fn(); } finally { process.env.NODE_ENV = before; }
        };
        const save = (app, body) => request(app).patch('/api/business/products/p1').set('Authorization', token(OWNER)).send(body);

        test('in production, the editor\'s save (stored pictures sent back, new price) is accepted', async () => {
            const { app, writes } = stand({ products: [product({ imageUrls: [OLD] })] });
            const res = await withEnv('production', () => save(app, { name: 'Jollof', priceUsdc: 3, imageUrls: [OLD] }));
            expect(res.status).toBe(200);
            expect(writes).toHaveLength(1);
            expect(writes[0].data).toMatchObject({ priceUsdc: 3, imageUrls: [OLD] });
        });

        test('in production, a newly added http picture is refused, localhost included', async () => {
            for (const added of ['http://new-host.example/b.jpg', 'http://localhost:3000/uploads/business/products/b.jpg']) {
                const { app, writes } = stand({ products: [product({ imageUrls: [OLD] })] });
                const res = await withEnv('production', () => save(app, { priceUsdc: 3, imageUrls: [OLD, added] }));
                expect([added, res.status, res.body.message]).toEqual([added, 400, 'Each image URL must be an https:// address.']);
                expect(writes).toHaveLength(0);
            }
        });

        test('in development, a localhost http picture (the local upload fallback) is accepted', async () => {
            const local = 'http://localhost:3000/uploads/business/products/b.jpg';
            const { app, writes } = stand({ products: [product({ imageUrls: [OLD] })] });
            const res = await withEnv('development', () => save(app, { priceUsdc: 3, imageUrls: [OLD, local] }));
            expect(res.status).toBe(200);
            expect(writes[0].data.imageUrls).toEqual([OLD, local]);
            const photos = await withEnv('development', () => request(app).patch('/api/business/products/p1/photos')
                .set('Authorization', token(PHOTOGRAPHER)).send({ media: { cutoutUrl: 'http://127.0.0.1:3000/uploads/c.png' } }));
            expect(photos.status).toBe(200);
        });
    });
});

describe('GET /api/business/products: what each reader is sent', () => {
    const list = (app, as, scope) => {
        const call = request(app).get('/api/business/products').set('Authorization', token(as));
        return scope ? call.set('x-admin-business-id', scope) : call;
    };

    test('photo-only staff get id, name, category, pictures, media and active state, nothing commercial', async () => {
        const { app } = stand();
        const res = await list(app, PHOTOGRAPHER);
        expect(res.status).toBe(200);
        expect(res.body.products).toHaveLength(2);
        for (const p of res.body.products) {
            expect(Object.keys(p).sort()).toEqual(PHOTO_FIELDS);
            for (const field of ['costPrice', 'costPriceGhs', 'supplierId', 'stockQty', 'priceUsdc', 'priceGhs', 'totalRevenue', 'sku', 'barcode']) {
                expect(p).not.toHaveProperty(field);
            }
        }
        // The edit record is part of photo work: it reopens the edit.
        expect(res.body.products[0].media.studio).toEqual(STUDIO);
    });

    test('the owner, staff with a product right and an admin looking in keep the whole row', async () => {
        for (const [as, scope] of [[OWNER], [STOCK_CLERK], [ADMIN, BIZ]]) {
            const { app } = stand();
            const res = await list(app, as, scope);
            expect([as, res.status]).toEqual([as, 200]);
            for (const p of res.body.products) {
                expect(p).toMatchObject({ costPrice: '1.10000000', supplierId: 'sup-1', stockQty: 40, priceUsdc: '2.50000000' });
                expect(p).toHaveProperty('priceGhs');
                expect(p.media.studio).toEqual(STUDIO);
            }
        }
    });
});

describe('public product reads leave out cost, supplier, sales, reorder level and media.studio', () => {
    // The public view of a product row: no costPrice, supplierId,
    // totalRevenue, lowStockThreshold or media.studio. Stock, SKU, barcode
    // and the selling price stay.
    const noStudio = (p) => {
        expect(p.media).toEqual({ cutoutUrl: 'https://cdn.example/a-cutout.png' });
        for (const hidden of ['costPrice', 'costPriceGhs', 'supplierId', 'totalRevenue', 'lowStockThreshold']) {
            expect([hidden, hidden in p]).toEqual([hidden, false]);
        }
        expect(p).toMatchObject({ stockQty: 40, sku: 'SKU-1', barcode: '123' });
        expect(p).toHaveProperty('priceUsdc');
    };

    test('signed in or not, the public read is the public view; the owner\'s own list keeps cost and supplier', async () => {
        const { app } = stand();
        for (const as of [null, CUSTOMER, OWNER, STOCK_CLERK]) {
            const call = request(app).get('/api/business/products/p1');
            const res = await (as ? call.set('Authorization', token(as)) : call);
            expect([as, res.status]).toEqual([as, 200]);
            noStudio(res.body.product);
        }
        const own = await request(app).get('/api/business/products').set('Authorization', token(OWNER));
        expect(own.body.products.find((p) => p.id === 'p1')).toMatchObject({
            costPrice: '1.10000000', costPriceGhs: '13.20', supplierId: 'sup-1', totalRevenue: '22.5', lowStockThreshold: 5,
        });
    });

    test('GET /api/business/products/:id', async () => {
        const { app, rows } = stand();
        const res = await request(app).get('/api/business/products/p1');
        expect(res.status).toBe(200);
        noStudio(res.body.product);
        expect(rows.get('p1').media.studio).toEqual(STUDIO);   // stored as it was
    });

    test('GET /api/business/:bizId/products', async () => {
        const { app } = stand();
        const res = await request(app).get(`/api/business/${BIZ_ID}/products`);
        expect(res.status).toBe(200);
        expect(res.body.products).toHaveLength(2);
        res.body.products.forEach(noStudio);
    });

    test('GET /api/business/:bizId/menu', async () => {
        const { app } = stand();
        const res = await request(app).get(`/api/business/${BIZ_ID}/menu`);
        expect(res.status).toBe(200);
        expect(res.body.sections[0].products).toHaveLength(1);
        res.body.sections[0].products.forEach(noStudio);
        expect(res.body.uncategorised).toHaveLength(1);
        res.body.uncategorised.forEach(noStudio);
    });

    test('GET /api/marketplace/business/:bizId', async () => {
        const { app } = stand();
        const res = await request(app).get(`/api/marketplace/business/${BIZ_ID}`);
        expect(res.status).toBe(200);
        expect(res.body.data.products).toHaveLength(2);
        res.body.data.products.forEach(noStudio);
        res.body.data.business.products.forEach(noStudio);
    });
});
