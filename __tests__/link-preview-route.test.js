// =============================================================================
// POST /api/chat/link-preview: signed-in people only, and 20 a minute each,
// because every call can make the server open a connection somewhere.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/cloudinaryService', () => ({ uploadToCloudinary: jest.fn(), deleteFromCloudinary: jest.fn(), IS_CONFIGURED: true }));

const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const service = { fetch: jest.fn(async (url) => (url.startsWith('http') ? { url, status: 'OK', title: 'T' } : null)) };
const app = express();
app.set('linkPreviewService', service);
app.set('prisma', { user: { findUnique: async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', isDeleted: false }) } });
app.use(express.json());
app.use('/api/chat', require('../routes/chatUploadRoutesExtended'));

const token = (id) => `Bearer ${jwt.sign({ id, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
const ask = (id, url = 'https://site.example/') => request(app).post('/api/chat/link-preview').set('Authorization', token(id)).send({ url });

beforeEach(() => service.fetch.mockClear());

test('signed out is refused before anything is fetched', async () => {
    const res = await request(app).post('/api/chat/link-preview').send({ url: 'https://site.example/' });
    expect(res.status).toBe(401);
    expect(service.fetch).not.toHaveBeenCalled();
});

test('a missing or refused URL is a 400', async () => {
    expect((await request(app).post('/api/chat/link-preview').set('Authorization', token(71))).status).toBe(400);
    expect((await ask(71, 'file:///etc/passwd')).status).toBe(400);
});

test('the 21st request in a minute is refused, for that person only', async () => {
    for (let i = 0; i < 20; i += 1) expect((await ask(72)).status).toBe(200);
    const refused = await ask(72);
    expect(refused.status).toBe(429);
    expect(service.fetch).toHaveBeenCalledTimes(20);
    expect((await ask(73)).status).toBe(200);
});
