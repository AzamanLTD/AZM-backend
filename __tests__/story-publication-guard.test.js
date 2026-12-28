// =============================================================================
// Who may publish a story in a business's name, and which files may be a story.
//
// POST /api/stories stored linkedBizId as sent, so any signed-in user could
// post as any business, and it took any file. The real route, multer, rights
// services and StoryService run; sign-in, Prisma and the upload are stand-ins.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({
    uploadToCloudinary: jest.fn(async (file) => ({ url: `https://cdn.example/${file.originalname}` })),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        req.user = { id: Number(req.get('x-user')), role: req.get('x-role') || 'USER' };
        if (req.get('x-scope')) req.adminBusinessScope = { businessProfileId: req.get('x-scope') };
        next();
    },
}));

const express = require('express');
const request = require('supertest');
const { uploadToCloudinary } = require('../services/cloudinaryService');
const StoryService = require('../services/storyService');

const OWNER = 1;
const PUBLISHER = 2;
const CLERK = 3;
const SUSPENDED = 4;
const STRANGER = 5;
const ADMIN = 6;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const iso = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(12)]);

let created;
let app;

beforeEach(() => {
    uploadToCloudinary.mockClear();
    created = [];
    // The owner has two businesses; 'first' is their default one.
    const businesses = [{ id: 'first', userId: OWNER }, { id: 'second', userId: OWNER, category: 'HOSPITALITY' }, { id: 'other', userId: STRANGER }];
    const staff = [
        { userId: PUBLISHER, businessProfileId: 'second', status: 'ACTIVE', role: 'MANAGER', permissions: ['marketing.publish'] },
        { userId: CLERK, businessProfileId: 'second', status: 'ACTIVE', role: 'CASHIER', permissions: ['marketing.view'] },
        { userId: SUSPENDED, businessProfileId: 'second', status: 'SUSPENDED', role: 'MANAGER', permissions: ['marketing.publish'] },
    ];
    const find = (rows) => async ({ where }) => {
        const wanted = where.businessProfileId_userId || where;
        return rows.find((row) => Object.entries(wanted).every(([k, v]) => row[k] === v)) || null;
    };
    const prisma = {
        businessProfile: { findFirst: find(businesses), findUnique: find(businesses) },
        businessEmployee: { findFirst: find(staff), findUnique: find(staff) },
        friendship: { findMany: async () => [] },
        storyOffer: { findMany: async () => [] },
        story: { create: async ({ data }) => { created.push(data); return { id: created.length, ...data }; } },
    };
    app = express();
    app.set('prisma', prisma);
    app.set('storyService', new StoryService(null, prisma, null, null));
    app.use('/api/stories', require('../routes/storyRoutes'));
});

const post = (user, fields = {}, { bytes = PNG, type = 'image/png', name = 'story.png', headers = {} } = {}) => {
    const req = request(app).post('/api/stories').set('x-user', String(user)).set(headers);
    for (const [key, value] of Object.entries(fields)) req.field(key, value);
    return req.attach('file', bytes, { filename: name, contentType: type });
};
const expectNothingKept = () => {
    expect(uploadToCloudinary).not.toHaveBeenCalled();
    expect(created).toEqual([]);
};

describe('a story in a business\'s name', () => {
    test.each([
        ['the owner', OWNER, 'first'],
        ['the owner, for a business that is not their default', OWNER, 'second'],
        ['active staff with marketing.publish', PUBLISHER, 'second'],
    ])('%s may publish it', async (_who, user, linkedBizId) => {
        const res = await post(user, { linkedBizId });
        expect(res.status).toBe(201);
        expect(created).toEqual([expect.objectContaining({ userId: user, businessProfileId: linkedBizId })]);
    });

    test.each([
        ['someone with no part in it', STRANGER, 'second'],
        ['staff without marketing.publish', CLERK, 'second'],
        ['suspended staff', SUSPENDED, 'second'],
        ['staff of a different business', PUBLISHER, 'other'],
        ['anyone, for a business that does not exist', OWNER, 'missing'],
        ['anyone, for an id too long to be one', OWNER, 'x'.repeat(65)],
        ['a repeated linkedBizId', OWNER, ['first', 'other']],
    ])('refused before the upload: %s', async (_who, user, linkedBizId) => {
        const res = await post(user, { linkedBizId });
        expect(res.status).toBe(403);
        expectNothingKept();
    });

    test('the business header cannot stand in for a right to the linked business', async () => {
        const res = await post(STRANGER, { linkedBizId: 'second' }, { headers: { 'x-azaman-business': 'other' } });
        expect(res.status).toBe(403);
        expectNothingKept();
    });

    test('an admin looking in cannot post it from their own account', async () => {
        const res = await post(ADMIN, { linkedBizId: 'second' }, { headers: { 'x-role': 'ADMIN', 'x-scope': 'second' } });
        expect(res.status).toBe(403);
        expectNothingKept();
    });
});

describe('a scheduled Stay listing', () => {
    const schedule = () => ({
        linkedBizId: 'second',
        caption: 'Friday music #event',
        eventStartsAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        eventEndsAt: new Date(Date.now() + 8 * 86400000).toISOString(),
    });

    test.each([
        ['owner photo', OWNER, PNG],
        ['publisher video', PUBLISHER, iso('isom')],
    ])('%s keeps both event dates through upload, storage and response', async (_name, user, bytes) => {
        const fields = schedule();
        const res = await post(user, fields, { bytes });
        expect(res.status).toBe(201);
        expect(uploadToCloudinary).toHaveBeenCalledTimes(1);
        expect(created).toEqual([expect.objectContaining({
            userId: user, businessProfileId: 'second',
            eventStartsAt: new Date(fields.eventStartsAt),
            eventEndsAt: new Date(fields.eventEndsAt),
            expiresAt: new Date(fields.eventEndsAt),
        })]);
        expect(res.body.story).toMatchObject({
            eventStartsAt: fields.eventStartsAt, eventEndsAt: fields.eventEndsAt, expiresAt: fields.eventEndsAt,
        });
    });

    test('a dated product share cannot silently become a personal story', async () => {
        const res = await request(app).post('/api/stories').set('x-user', String(OWNER))
            .field('productId', 'product').field('eventStartsAt', schedule().eventStartsAt);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('EVENT_FORMAT');
        expectNothingKept();
    });

    test('a clerk cannot publish an event for the hotel', async () => {
        const res = await post(CLERK, schedule());
        expect(res.status).toBe(403);
        expectNothingKept();
    });

    test('a different category cannot publish a scheduled Stay listing', async () => {
        const res = await post(OWNER, { ...schedule(), linkedBizId: 'first' });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('EVENT_HOTEL');
        expectNothingKept();
    });

    test('an unscheduled hotel post still lasts a day', async () => {
        const before = Date.now();
        const res = await post(PUBLISHER, { linkedBizId: 'second', caption: '#event Tonight' });
        expect(res.status).toBe(201);
        expect(res.body.story.eventStartsAt).toBeUndefined();
        expect(res.body.story.eventEndsAt).toBeUndefined();
        const expiry = Date.parse(res.body.story.expiresAt);
        expect(expiry).toBeGreaterThanOrEqual(before + 86400000);
        expect(expiry).toBeLessThanOrEqual(Date.now() + 86400000);
    });
});

describe('a personal story', () => {
    test.each([['no linkedBizId', {}], ['an empty linkedBizId', { linkedBizId: '' }]])('needs no business: %s', async (_label, fields) => {
        const res = await post(STRANGER, { caption: 'Mine', ...fields });
        expect(res.status).toBe(201);
        expect(created).toEqual([expect.objectContaining({ userId: STRANGER, caption: 'Mine', businessProfileId: null })]);
    });
});

describe('story files', () => {
    test.each([
        ['PNG', PNG, 'story.png'],
        ['JPEG', Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(12)]), 'story.jpg'],
        ['GIF', Buffer.from('GIF89a..........'), 'story.gif'],
        ['WebP', Buffer.from('RIFF....WEBPVP8 '), 'story.webp'],
        ['HEIC', iso('heic'), 'story.heic'],
        ['MP4', iso('isom'), 'story.mp4'],
        ['3GP', iso('3gp5'), 'story.mp4'],
        ['MOV', iso('qt  '), 'story.mov'],
        ['WebM', Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.alloc(12)]), 'story.webm'],
    ])('%s is accepted as the app sends it, named after its content', async (_type, bytes, stored) => {
        const res = await post(STRANGER, {}, { bytes, type: 'application/octet-stream', name: 'page.html' });
        expect(res.status).toBe(201);
        expect(uploadToCloudinary).toHaveBeenCalledWith(expect.objectContaining({ originalname: stored, buffer: bytes }), 'stories');
    });

    test.each([
        ['text', Buffer.from('plain text file'), 'text/plain'],
        ['text called a picture', Buffer.from('plain text file'), 'image/png'],
        ['text called a video', Buffer.from('plain text file'), 'video/mp4'],
        ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'],
        ['PDF', Buffer.from('%PDF-1.7 ........'), 'application/pdf'],
        ['audio in an MP4 container', iso('M4A '), 'video/mp4'],
        ['an empty file', Buffer.alloc(0), 'image/png'],
    ])('refused before the upload: %s', async (_label, bytes, type) => {
        const res = await post(STRANGER, {}, { bytes, type });
        expect(res.status).toBe(415);
        expectNothingKept();
    });
});
