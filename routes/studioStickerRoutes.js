'use strict';

const express = require('express');
const path = require('node:path');
const catalog = require('../assets/studio/fluent-v1/catalog.json');

const router = express.Router();
const root = path.resolve(__dirname, '../assets/studio/fluent-v1');
const files = new Set(catalog.items.map(item => item.id + '.png'));
files.add('LICENSE');

// Drafts reference a pack and item ID. A changed image requires a new pack.
router.get('/', (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600').json({ success: true, data: catalog });
});

router.get('/:file', (req, res) => {
  if (!files.has(req.params.file)) return res.sendStatus(404);
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(req.params.file === 'LICENSE' ? 'text/plain' : 'image/png');
  return res.sendFile(req.params.file, { root, immutable: true, maxAge: '365d' });
});

module.exports = router;
