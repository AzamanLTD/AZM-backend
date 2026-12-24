'use strict';
// =============================================================================
// The size and main colour of a picture: from its bytes when it is uploaded,
// from the picture store for old ones, and unknown when nobody measured it.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const pictures = require('../services/pictureInfo');
const { fillPictureSizes, publicIdOf } = require('../scripts/fill-picture-sizes');

describe('a picture before it has loaded', () => {
    const solid = (width, height, background) => sharp({ create: { width, height, channels: 3, background } });

    test('size and colour come from the file, a sideways photo turned upright', async () => {
        const file = await solid(300, 200, '#c86432').jpeg().withMetadata({ orientation: 6 }).toBuffer();
        const info = await pictures.measurePicture(file);
        expect([info.width, info.height]).toEqual([200, 300]);
        expect(info.color).toMatch(/^#C[6-9A]6[2-6]3[0-4]$/);
    });

    test('bytes that are no picture are unknown, never an error', async () => {
        expect(await pictures.measurePicture(Buffer.from('nothing'))).toBeNull();
        expect(await pictures.measurePicture(null)).toBeNull();
    });

    test('unknown stays unknown, the order holds, and there are at most eight', () => {
        const urls = Array.from({ length: 10 }, (_, i) => `https://p.test/${i}.jpg`);
        const known = new Map([[urls[1], { width: 800, height: 1000, color: '#aabbcc' }], [urls[2], { width: -4, height: 10, color: 'red' }]]);
        const out = pictures.picturesOf([urls[0], 7, ...urls.slice(1)], known);
        expect(out).toHaveLength(8);
        expect(out[0]).toEqual({ url: urls[0], width: null, height: null, color: null });
        expect(out[1]).toEqual({ url: urls[1], width: 800, height: 1000, color: '#AABBCC' });
        expect(out[2]).toEqual({ url: urls[2], width: null, height: null, color: null });
        expect(pictures.picturesOf(null, known)).toEqual([]);
    });

    test('a database that cannot answer means unknown, not a failure', async () => {
        const down = { pictureInfo: { upsert: async () => { throw new Error('down'); }, findMany: async () => { throw new Error('down'); } } };
        expect(await pictures.rememberPicture(down, 'https://p.test/a.jpg', { width: 1, height: 1 })).toBe(false);
        expect((await pictures.describePictures(down, ['https://p.test/a.jpg'])).size).toBe(0);
    });
});

describe('filling in old pictures', () => {
    const at = (name) => `https://res.cloudinary.com/shopcloud/image/upload/v1700000000/azaman/business/products/${name}.jpg`;

    test('only the store’s own untouched files are named', () => {
        expect(publicIdOf(at('a'), 'shopcloud')).toBe('azaman/business/products/a');
        for (const url of ['https://elsewhere.test/a.jpg', at('a').replace('/upload/', '/upload/w_200/'), at('a').replace('https', 'http'), 'nonsense']) {
            expect(publicIdOf(url, 'shopcloud')).toBeNull();
        }
        expect(publicIdOf(at('a'), 'anothercloud')).toBeNull();
    });

    function store(products) {
        const rows = new Map();
        return {
            rows,
            prisma: {
                businessProduct: { findMany: async ({ where, take }) => products.filter((p) => p.id > where.id.gt).slice(0, take) },
                pictureInfo: {
                    findMany: async ({ where }) => where.url.in.filter((u) => rows.has(u)).map((url) => ({ url })),
                    createMany: async ({ data }) => { data.forEach((r) => rows.set(r.url, r)); return { count: data.length }; },
                },
            },
        };
    }
    const lookup = jest.fn(async (ids) => ids.filter((id) => !id.endsWith('gone')).map((public_id) => ({ public_id, width: 600, height: 900 })));
    beforeEach(() => lookup.mockClear());

    test('counts without writing or asking unless told to write', async () => {
        const { prisma, rows } = store([{ id: 'p1', imageUrls: [at('a'), 'https://elsewhere.test/b.jpg'] }]);
        const result = await fillPictureSizes({ prisma, cloudName: 'shopcloud', lookup, pause: 0 });
        expect(result).toMatchObject({ products: 1, unknown: 2, elsewhere: 1, asked: 0, filled: 0, after: null });
        expect(lookup).not.toHaveBeenCalled();
        expect(rows.size).toBe(0);
    });

    test('stops at its limit and goes on from there without asking twice', async () => {
        const { prisma, rows } = store([{ id: 'p1', imageUrls: ['a', 'b', 'gone'].map(at) }]);
        const run = (after) => fillPictureSizes({ prisma, cloudName: 'shopcloud', lookup, write: true, limit: 2, after, pause: 0 });
        const first = await run('');
        expect(first).toMatchObject({ asked: 2, filled: 2, after: '' });
        const second = await run(first.after);
        expect(second).toMatchObject({ asked: 1, filled: 0, notFound: 1, after: null });
        expect(rows.get(at('a'))).toEqual({ url: at('a'), width: 600, height: 900, color: null });
        await expect(fillPictureSizes({ prisma, cloudName: 'shopcloud', lookup, limit: 1e6 })).rejects.toThrow(/limit/);
    });
});

test('the release step makes the table the migration makes', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    expect(read('infra/install-app-schema-overlay.js')).toContain("name: '20261224235600_picture_info', created: ['PictureInfo']");
    const migration = read('prisma/migrations/20261224235600_picture_info/migration.sql');
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS "PictureInfo"');
    expect(migration).not.toMatch(/\b(DROP|DELETE|UPDATE|ALTER)\b/);
});
