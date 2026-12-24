'use strict';

/**
 * GET /api/config/money-actions says exactly what the launch guard does.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const guard = require('../middleware/phaseOnePayments');
const { MONEY_ACTIONS, moneyActions } = require('../services/moneyActions');

const app = express();
app.use(express.json());
app.use('/api', guard);
app.use('/api/config', require('../routes/configRoutes'));
app.use((req, res) => res.sendStatus(204));

test('each answer matches what the guard does with that request', async () => {
    const { body } = await request(app).get('/api/config/money-actions').expect(200);
    expect(Object.keys(body.actions).sort()).toEqual(Object.keys(MONEY_ACTIONS).sort());
    for (const [name, route] of Object.entries(MONEY_ACTIONS)) {
        const res = await request(app).post(`/api${route.replace(':id', 'one')}`).send({});
        expect([name, body.actions[name]]).toEqual([name, res.status !== 403]);
    }
});

test('an action opens by itself when its path leaves the list', () => {
    const stopped = guard.STOPPED_POSTS.filter((p) => p !== MONEY_ACTIONS.payrollDisburse);
    expect(moneyActions(stopped)).toMatchObject({ payrollDisburse: true, orderRefund: false });
});

test('every named action is a real route', () => {
    const source = fs.readFileSync(path.join(__dirname, '../routes/businessOSRoutes.js'), 'utf8');
    for (const route of Object.values(MONEY_ACTIONS)) {
        expect(source).toContain(`router.post('${route.replace('/business-os', '')}'`);
    }
});
