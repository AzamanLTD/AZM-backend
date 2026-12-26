/**
 * Highlights are no longer offered: nothing new is kept in one, and what a
 * person kept before can still be read and removed.
 */
jest.mock('../middleware/authMiddleware', () => ({ protect: (req, _res, next) => { req.user = { id: 7 }; next(); } }));
jest.mock('../services/storyHighlightService', () => ({
    createHighlight: jest.fn(), addItemToHighlight: jest.fn(), listHighlights: jest.fn(async () => []), deleteHighlight: jest.fn(async () => {}),
}));

const express = require('express');
const request = require('supertest');
const service = require('../services/storyHighlightService');

const app = express().use(express.json()).use('/api/stories', require('../routes/storyHighlightRoutes'));

test.each(['/api/stories/highlights', '/api/stories/highlights/3/items'])('POST %s keeps nothing', async (path) => {
    const res = await request(app).post(path).send({ title: 'Accra', storyId: 1 });
    expect([res.status, res.body.code]).toEqual([410, 'HIGHLIGHTS_CLOSED']);
    expect(service.createHighlight).not.toHaveBeenCalled();
    expect(service.addItemToHighlight).not.toHaveBeenCalled();
});

test('the list still answers, and an old one can be removed', async () => {
    expect((await request(app).get('/api/stories/highlights')).body).toEqual({ success: true, data: [] });
    expect((await request(app).delete('/api/stories/highlights/3')).status).toBe(200);
});
