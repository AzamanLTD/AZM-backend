// =============================================================================
// POST /api/chat/upload-media (the legacy chat picture upload) is for
// signed-in callers only, and a caller who is not signed in is refused
// before the file is read.
//
// It had no sign-in check: anyone could put pictures into chat/images. Its
// one caller, the app's in-trade chat (widgets/chat_interface.dart), sends the
// user's token through ApiClient.multipart.
//
// Every multer read in routes/chatUploadRoutesExtended is recorded, so a test
// can tell whether the file was read at all.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({
    uploadToCloudinary: jest.fn(async (file, folder) => ({ url: `https://res.cloudinary.com/demo/${folder}/${file.originalname}` })),
    deleteFromCloudinary: jest.fn(),
    IS_CONFIGURED: true,
}));
const mockReads = [];
jest.mock('multer', () => {
    const real = jest.requireActual('multer');
    const recording = (opts) => {
        const instance = real(opts);
        for (const method of ['single', 'array', 'fields', 'any', 'none']) {
            const original = instance[method].bind(instance);
            instance[method] = (...args) => {
                const read = original(...args);
                return (req, res, next) => { mockReads.push(req.originalUrl); return read(req, res, next); };
            };
        }
        return instance;
    };
    return Object.assign(recording, real);
});

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { uploadToCloudinary } = require('../services/cloudinaryService');

const USER = 9101;

function build() {
    const app = express();
    app.set('prisma', {
        user: {
            findUnique: async ({ where }) => (where.id === USER
                ? { tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false }
                : null),
        },
    });
    app.use('/api/chat', require('../routes/chatUploadRoutesExtended'));
    return app;
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const post = (app, authorization) => {
    const call = request(app).post('/api/chat/upload-media');
    return (authorization ? call.set('Authorization', authorization) : call)
        .attach('file', JPEG, { filename: 'shot.jpg', contentType: 'image/jpeg' });
};

beforeEach(() => {
    mockReads.length = 0;
    uploadToCloudinary.mockClear();
});

test('a request with no token is refused with 401, and the file is never read', async () => {
    const res = await post(build());
    expect(res.status).toBe(401);
    expect(mockReads).toEqual([]);
    expect(uploadToCloudinary).not.toHaveBeenCalled();
});

test('a forged token, or one for an account that is gone, is refused the same way', async () => {
    const app = build();
    const forged = await post(app, `Bearer ${jwt.sign({ id: USER, tokenVersion: 0 }, 'not-the-secret')}`);
    const gone = await post(app, `Bearer ${jwt.sign({ id: 424242, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
    expect([forged.status, gone.status]).toEqual([401, 401]);
    expect(mockReads).toEqual([]);
    expect(uploadToCloudinary).not.toHaveBeenCalled();
});

test('a signed-in user still uploads a chat picture, as the app\'s trade chat does', async () => {
    const res = await post(build(), `Bearer ${jwt.sign({ id: USER, tokenVersion: 0 }, process.env.JWT_SECRET)}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
        mediaUrl: 'https://res.cloudinary.com/demo/chat/images/shot.jpg',
        path: 'https://res.cloudinary.com/demo/chat/images/shot.jpg',
        url: 'https://res.cloudinary.com/demo/chat/images/shot.jpg',
    });
    expect(mockReads).toEqual(['/api/chat/upload-media']);
});
