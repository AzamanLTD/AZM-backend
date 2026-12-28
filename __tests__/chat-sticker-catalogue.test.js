'use strict';

const express = require('express');
const request = require('supertest');
const { createHash } = require('node:crypto');

jest.mock('../src/config/logger', () => ({}));
jest.mock('../controllers/chatController', () => ({
    getChatHistory: (req, res) => res.json({ trade: req.params.tradeId }),
    sendMessage: jest.fn(),
    sendImageMessage: jest.fn(),
}));
jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => req.get('Authorization') ? next() : res.sendStatus(401),
}));
jest.mock('../middleware/banGuardMiddleware', () => ({ protectActive: jest.fn() }));
jest.mock('../middleware/refuseStickers', () => jest.fn());

const app = express();
app.use('/api/chat', require('../routes/chatRoutes'));
const path = '/api/chat/stickers';
const get = () => request(app).get(path).set('Authorization', 'Bearer mock-member');

test('the catalogue requires authentication even for cached requests, and history remains reachable', async () => {
    await request(app).get(path).expect(401);
    await request(app).get(path).set('If-None-Match', '*').expect(401);
    await request(app).get('/api/chat/7').set('Authorization', 'Bearer mock-member').expect(200, { trade: '7' });
});

test('clients can privately revalidate the exact returned representation', async () => {
    const first = await get().expect(200).expect('Content-Type', /application\/json/);
    const tag = 'W/"' + createHash('sha256').update(first.text).digest('hex') + '"';
    expect(first.headers.etag).toBe(tag);
    expect(first.headers.vary).toContain('Authorization');
    expect(first.headers['cache-control']).toBe('private, no-cache, must-revalidate');
    const hit = await get().set('If-None-Match', tag).expect(304);
    expect(hit.text).toBe('');
    expect(hit.headers.etag).toBe(tag);
    await get().set('If-None-Match', '"old"').expect(200).expect('ETag', tag);
});

test('version one contains precisely the two approved packs, preserving gaps and excluding retired paths', async () => {
    const { body } = await get().expect(200);
    expect(body.schemaVersion).toBe(1);
    expect(body.packs).toHaveLength(2);
    const expected = [
        ['boys-club', 'Boys Club', 'BoysClub', 30, [7, 12, 18, 20, 21]],
        ['resistance-dog', 'Resistance Dog', 'ResistanceDog', 25, [9, 12, 22]],
    ];
    const ids = new Set();
    expected.forEach(([id, name, prefix, last, retired], i) => {
        const pack = body.packs[i];
        expect(pack).toMatchObject({ id, name, version: 1, source: 'bundled' });
        const numbers = Array.from({ length: last }, (_, j) => j + 1).filter(n => !retired.includes(n));
        expect(pack.stickers).toHaveLength(numbers.length);
        numbers.forEach((n, j) => {
            const suffix = String(n).padStart(2, '0');
            const file = pack.stickers[j];
            expect(file).toEqual({
                id: id + '-' + suffix, name: expect.stringMatching(/\S/),
                legacyPath: 'assets/stickers/packs/' + prefix + '-' + suffix + '.tgs',
                sha256: expect.stringMatching(/^[a-f0-9]{64}$/), bytes: expect.any(Number),
            });
            expect(Number.isSafeInteger(file.bytes) && file.bytes > 0).toBe(true);
            ids.add(file.id);
        });
    });
    expect(ids.size).toBe(47);
    expect(body.packs[0].stickers[4].name).toBe('Having a drink');
    expect(body.packs[1].stickers.at(-2).name).toBe("Let's go");
});
