'use strict';

// Disposable identities, real collector and aggregate handlers, no database.
if (process.env.OPERATIONS_LAB !== '1') throw new Error('Set OPERATIONS_LAB=1 for the local operations test');
process.env.OPERATIONS_ENABLED = '1';
const express = require('express');
const ops = require('../src/observability/operations');
const app = express();
app.use(ops.observe, express.json({ limit: '2kb' }));
function localIdentity(token) {
    return (req, res, next) => {
        if (req.headers.authorization !== 'Bearer ' + token) return res.sendStatus(403);
        req.user = { id: 1 };
        next();
    };
}
ops.mountClient(app, (req, res, next) => next(), localIdentity('lab-device'));
app.get('/api/admin/system-health/operations', localIdentity('lab-admin'), ops.getOperations);
const server = app.listen(53135, '127.0.0.1', () => console.log('Operations lab ready'));
setTimeout(() => server.close(), 180000).unref();
