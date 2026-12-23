'use strict';

const express = require('express');
const request = require('supertest');
const { createHash } = require('node:crypto');
const app = express();
const base = '/api/storefront/stickers/fluent-v1';
app.use(base, require('../routes/studioStickerRoutes'));

test('Studio and Flutter can resolve the same versioned sticker bytes and attribution', async () => {
  const { body: { data } } = await request(app).get(base).expect(200);
  expect(data.pack).toBe('fluent-v1');
  expect(new Set(data.items.map(i => i.id)).size).toBe(24);
  expect(data.items).toHaveLength(24);
  const license = await request(app).get(data.license).expect(200);
  expect(license.text).toContain('Copyright (c) Microsoft Corporation');
  for (const item of data.items) {
    const { body } = await request(app).get(item.path)
      .expect(200).expect('Content-Type', 'image/png').expect('Cache-Control', /immutable/);
    expect(createHash('sha256').update(body).digest('hex')).toBe(item.sha256);
    expect([body.readUInt32BE(16), body.readUInt32BE(20)]).toEqual([item.width, item.height]);
  }
});

test.each(['catalog.json', 'unknown.png', 'hamburger.svg', 'toString', 'LICENSE.png'])(
  'unlisted file %s stays unavailable', async file => {
    await request(app).get(base + '/' + file).expect(404);
  }
);
