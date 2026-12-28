'use strict';

const express = require('express');
const request = require('supertest');
const sharp = require('sharp');

jest.mock('../src/config/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('../src/observability/providerActivity', () => ({ succeeded: jest.fn(), failed: jest.fn() }));
jest.mock('cloudinary', () => ({ v2: {
    config: jest.fn(),
    uploader: { upload_stream: jest.fn(), destroy: jest.fn() },
} }));

const keys = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
const before = keys.map(k => process.env[k]);
const { uploader } = require('cloudinary').v2;
const upload = require('../middleware/uploadMiddleware');
const { markAsPaid } = require('../controllers/tradeController');
let image;
beforeAll(async () => {
    keys.forEach(k => { process.env[k] = 'test-only'; });
    image = await sharp({ create: { width: 5, height: 4, channels: 3, background: '#123456' } }).png().toBuffer();
});
afterAll(() => keys.forEach((k,i) => {
    if (before[i] == null) delete process.env[k];
    else process.env[k] = before[i];
}));

function fixture(overrides = {}) {
    const app = express();
    const row = { id: 12, userId: 1, vendorId: 2, status: 'PENDING_PAYMENT', ...overrides };
    const trade = {
        findUnique: jest.fn(async () => row),
        updateMany: jest.fn(async ({data}) => { Object.assign(row, data); return {count:1}; }),
    };
    const message = { create: jest.fn(async ({data}) => data) };
    const db = { trade, message, conversation: { findUnique: async () => ({ id: 'chat' }) } };
    db.$transaction = jest.fn(fn => fn(db));
    app.set('prisma', db);
    app.set('socketio', { to: () => ({ emit: jest.fn() }) });
    app.set('notificationService', { sendNotification: jest.fn() });
    app.post('/', upload.single('proof'), (req,res) => {
        expect(req.file.path).toBeUndefined();
        req.user = { id: 1 };
        return markAsPaid(req,res);
    });
    app.use((err,req,res,next) => res.sendStatus(400));
    const send = (id='12', bytes=image, name='receipt.png', type='image/png') =>
        request(app).post('/').field('tradeId',id).attach('proof',bytes,{filename:name,contentType:type});
    return { send, db, trade, message };
}

beforeEach(() => {
    jest.clearAllMocks();
    uploader.upload_stream.mockImplementation((options, done) => ({
        end: () => done(null, { secure_url:'https://storage.invalid/image', public_id:'proof-id' }),
    }));
    uploader.destroy.mockResolvedValue({result:'ok'});
});

test('only the current buyer of a pending trade reaches storage', async () => {
    const { send } = fixture();
    for (const id of ['0', '1a', '2147483648']) await send(id).expect(400);
    await fixture({userId:2}).send().expect(404);
    await fixture({status:'CANCELLED'}).send().expect(409);
    expect(uploader.upload_stream).not.toHaveBeenCalled();
});

test('unsupported names, mismatched types, bad bytes and oversized pictures stop in memory', async () => {
    const {send}=fixture();
    await send('12',image,'receipt.txt').expect(400);
    await send('12',image,'receipt.png','image/jpeg').expect(400);
    await send('12',Buffer.from('unreadable')).expect(400);
    await send('12',Buffer.alloc(5*1024*1024+1)).expect(400);
    expect(uploader.upload_stream).not.toHaveBeenCalled();
});

test('a phone upload commits once and writes both messages', async () => {
    const {send,trade,message}=fixture();
    await send('12',image,'receipt.PNG','application/octet-stream').expect(200);
    expect(trade.updateMany.mock.calls[0][0].where).toMatchObject({id:12,userId:1});
    expect(message.create).toHaveBeenCalledTimes(2);
    await send().expect(409);
    expect(uploader.upload_stream).toHaveBeenCalledTimes(1);
    expect(uploader.destroy).not.toHaveBeenCalled();
});

test('a lost claim removes only this unneeded image', async () => {
    const {send,trade,message}=fixture();
    trade.updateMany.mockResolvedValue({count:0});
    await send().expect(409);
    expect(message.create).not.toHaveBeenCalled();
    expect(uploader.destroy).toHaveBeenCalledWith('proof-id',{resource_type:'image',invalidate:true});
});

test('a lost response cannot delete committed evidence', async () => {
    const {db,send}=fixture();
    db.$transaction.mockImplementation(async fn => {
        await fn(db);
        throw new Error('lost response');
    });
    await send().expect(503);
    expect(uploader.destroy).not.toHaveBeenCalled();
});

test('only legacy image links pass through the local proof directory', async () => {
    const app = express();
    app.use('/uploads', require('../src/middleware/localStoryMedia'), (req,res) => res.sendStatus(204));
    await request(app).get('/uploads/proofs/proof-42-123.jpg').expect(204)
        .expect('X-Content-Type-Options', 'nosniff').expect('Cache-Control', 'private, no-store');
    await request(app).get('/uploads/proofs/document.txt').expect(404);
    await request(app).get('/uploads/proofs/subfolder/receipt.png').expect(404);
    await request(app).get('/uploads/avatars/image.png').expect(204);
});

test('storage unavailability never switches to local public files', async () => {
    const previous = process.env.CLOUDINARY_CLOUD_NAME;
    try {
        process.env.CLOUDINARY_CLOUD_NAME = 'mock';
        const {send,db}=fixture();
        await send().expect(503);
        expect(uploader.upload_stream).not.toHaveBeenCalled();
        expect(db.$transaction).not.toHaveBeenCalled();
    } finally {
        process.env.CLOUDINARY_CLOUD_NAME = previous;
    }
});
