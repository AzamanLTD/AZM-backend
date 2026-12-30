'use strict';

const { EventEmitter } = require('node:events');
const { createRecentRequests } = require('../src/observability/recentRequests');
const express = require('express');
const request = require('supertest');

let app, tracker, time, create;
beforeEach(() => {
  time = Date.now();
  create = jest.fn().mockResolvedValue({ id: 7 });
  tracker = createRecentRequests(() => time);
  app = express();
  app.set('prisma', { auditLog: { create } });
  app.use((req, res, next) => {
    req.user = { id: 42, role: 'SUPER_ADMIN' };
    req.effectiveAdminRole = req.get('test-role');
    next();
  });
  app.get('/list', tracker.getRequests);
  app.get('/address/:id', tracker.getAddress);
});
function emit(statusCode, overrides = {}, duration = 10, invalidJson = false) {
  const res = Object.assign(new EventEmitter(), {
    statusCode, locals: { invalidJson }, writableFinished: !!statusCode,
  });
  tracker.observe({
    path: '/api/auth/admin-session/login/secret', method: 'POST',
    ip: '::ffff:192.0.2.8', headers: { authorization: 'secret' },
    body: { password: 'secret' }, ...overrides,
  }, res, jest.fn());
  time += duration;
  if (statusCode) res.emit('finish');
  res.emit('close');
}
const get = (path, role = 'SUPER_ADMIN') => request(app).get(path).set('test-role', role);
const list = async () => (await get('/list').expect(200)).body.data.events;

test('only the effective super admin gets the sample and address, never via token role', async () => {
  emit(200);
  const [{ id }] = await list();
  for (const role of ['', 'SUPPORT_ADMIN', 'ADMIN']) {
    await get('/list', role).expect(403);
    await get('/address/' + id, role).expect(403);
  }
  expect(create).not.toHaveBeenCalled();
  const reveal = await get('/address/' + id).expect('Cache-Control', /no-store/).expect(200);
  expect(reveal.body.data.address).toBe('192.0.2.8');
  expect(create.mock.calls[0][0].data).toMatchObject({
    actorId: 42, action: 'VIEW_REQUEST_ADDRESS', targetId: id, ipAddress: null,
  });
  expect(JSON.stringify(create.mock.calls)).not.toContain('192.0.2.8');
  create.mockResolvedValueOnce(null);
  await get('/address/' + id).expect(503);
});

test('no untrusted details, duplicate close or monitoring traffic in the sample', async () => {
  emit(400, {}, 7, true);
  emit(200, { path: '/api/admin/system-health/requests/secret/address' });
  emit(200, { path: '/healthz' });
  emit(404, { path: '/secret', method: 'secret', ip: 'secret' });
  const result = await get('/list').expect('Cache-Control', /no-store/).expect(200);
  expect(result.text).not.toMatch(/secret|192\.0\.2/);
  const events = result.body.data.events;
  expect(events).toHaveLength(2);
  expect(events[0]).toMatchObject({ area: 'Other', method: 'OTHER', signal: 'rejected' });
  expect(events[1]).toMatchObject({ area: 'Admin sign-in', signal: 'invalid_json', durationMs: 7 });
  expect((await get('/address/' + events[0].id)).body.data.address).toBeNull();
});

test('issues survive normal traffic but both are bounded and expire', async () => {
  for (let i = 0; i < 100; i++) emit(502);
  for (let i = 0; i < 100; i++) emit(200);
  const events = await list();
  expect(events).toHaveLength(80);
  expect(events.filter(e => e.signal === 'server_error')).toHaveLength(50);
  time += 900000;
  await get('/address/' + events[0].id).expect(404);
  expect(await list()).toEqual([]);
  expect(create).not.toHaveBeenCalled();
});

test('uses the final response and marks interruptions separately', async () => {
  emit(401); emit(403); emit(429); emit(null); emit(201, {}, 1500);
  expect((await list()).map(e => e.signal)).toEqual([
    'slow', 'interrupted', 'rate_limited', 'denied', 'denied',
  ]);
});

test('process totals include every response once even when the sample rotates', async () => {
  const start = time;
  for (let i = 0; i < 120; i++) emit(403);
  for (let i = 0; i < 85; i++) emit(200);
  emit(401);
  emit(500);
  emit(429);
  emit(400, {}, 4, true);
  emit(404);
  emit(null);
  emit(200, { path: '/api/business-os/transit/secret' }, 1500);
  emit(200, { path: '/health' });
  emit(403, { path: '/api/admin/system-health/requests' });
  emit(204, { method: 'OPTIONS' });
  const { body: { data } } = await get('/list').expect(200);
  expect(data.events).toHaveLength(80);
  expect(data.events[0].area).toBe('Business operations');
  expect(data.summary).toEqual({
    since: new Date(start).toISOString(), until: new Date(time).toISOString(),
    counts: { ok: 85, slow: 1, denied: 121, server_error: 1, rate_limited: 1,
      invalid_json: 1, interrupted: 1, rejected: 1 },
  });
});

test('rolling seconds expire at the boundary and repeated reads do not count themselves', async () => {
  time = Math.ceil(time / 1000) * 1000;
  emit(503, {}, 0);
  time += 899999;
  emit(403, {}, 0);
  const read = async () => (await get('/list')).body.data.summary.counts;
  expect(await read()).toMatchObject({ server_error: 1, denied: 1 });
  time++;
  expect(await read()).toMatchObject({ server_error: 0, denied: 1 });
  emit(429, {}, 0);
  expect(await read()).toMatchObject({ server_error: 0, rate_limited: 1, denied: 1 });
  time += 900000;
  expect(Object.values(await read()).every(value => value === 0)).toBe(true);
});

test('versioned requests retain their area without counting health reads or exposing paths', async () => {
  emit(403, {path:'/api/v2/admin/system-health/requests'});
  emit(429, {path:'/api/v1/direct-messages/secret'});
  emit(500, {path:'/api/v1/payment-requests/secret'});
  const { body: { data } } = await get('/list').expect(200);
  expect(data.events.map(event => event.area)).toEqual(['Payments', 'Messaging']);
  expect(JSON.stringify(data)).not.toContain('secret');
  expect(data.summary.counts).toMatchObject({denied: 0, rate_limited: 1, server_error: 1});
});

test('includes only abnormal summary reads without sampling probes, IP reveals or admin addresses', async () => {
  const poll = (suffix, code, duration) => emit(code, {
    path: '/api/v1/admin/system-health/' + suffix, method: 'GET',
  }, duration);
  poll('attention', 200, 1499);
  poll('overview', 200, 10);
  poll('requests', 500, 2000);
  poll('requests/secret/address', 503, 2000);
  poll('overview', 503, 14);
  poll('attention/', 200, 1500);
  const { body: { data } } = await get('/list').expect(200);
  expect(data.events.map(row => [row.area, row.signal])).toEqual([
    ['Admin queues', 'slow'], ['System overview', 'server_error'],
  ]);
  expect(data.summary.counts).toMatchObject({ slow: 1, server_error: 1, ok: 0 });
  for (const row of data.events) {
    expect((await get('/address/' + row.id)).body.data.address).toBeNull();
  }
  expect(create).not.toHaveBeenCalled();
  expect(JSON.stringify(data)).not.toMatch(/secret|192\.0\.2/);
});
