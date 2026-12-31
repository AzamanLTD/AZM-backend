'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn() }));
jest.mock('../services/storefrontService', () => ({ validateNitroEligibility: async () => ({ eligible: true }) }));

// Each worker gets its own module cache, process memory and pending renders.
// Only the Redis keyspace and the database rows are shared.
function worker(client) {
  let service;
  jest.isolateModules(() => {
    jest.doMock('../src/lib/redisConnection', () => ({ getRedis: () => client }));
    service = require('../services/storefrontRenderService');
  });
  return service;
}

const shop = 'shop';
const payload = 'storefront:render:shop';
const ticket = '{storefront:render:shop}:fill';
function sharedStore() {
  const entries = new Map();
  const client = {
    status: 'ready',
    del: jest.fn(async (...keys) => keys.forEach(k => entries.delete(k))),
    eval: jest.fn(async (script, n, key, marker, token, ttl, json) => {
      if (n !== 2 || marker !== '{' + key + '}:fill' || !(ttl > 0)) throw new Error('Bad Redis call');
      if (json === undefined) {
        if (entries.has(key)) return [entries.get(key), null];
        if (!entries.has(marker)) entries.set(marker, token);
        return [null, entries.get(marker)];
      }
      if (entries.get(marker) !== token) return 0;
      entries.set(key, json);
      entries.delete(marker);
      return 1;
    }),
  };
  return { entries, client };
}

function database() {
  const db = {
    revision: 1,
    businessStorefrontLayout: {
      findUnique: jest.fn(async () => ({
        layoutJson: { tiles: [], experience: db.revision === 1
          ? { welcome: { version: 1, template: 'curtain', palette: 'logo', motion: 'reveal' } }
          : {} },
        theme: {}, publishedAt: db.revision,
      })),
    },
    businessProfile: { findUnique: async () => ({ category: 'RETAIL' }) },
    businessStorefrontWidgetCatalog: { findMany: jest.fn(async () => []) },
  };
  return db;
}

test('a legacy cached page receives the default without reading the database or rewriting the cache', async () => {
  const { entries, client } = sharedStore();
  const db = database();
  const legacy = JSON.stringify({ business: { category: 'RETAIL' }, experience: { welcomePlacement: 'left' }, publishedAt: 1 });
  entries.set(payload, legacy);
  const result = await worker(client).renderStorefront(db, shop);
  expect(result.experience.welcome).toEqual({ version: 1, template: 'signature', palette: 'brand', motion: 'settle' });
  expect(result.experience).not.toHaveProperty('welcomePlacement');
  expect(result.publishedAt).toBe(1);
  expect(entries.get(payload)).toBe(legacy);
  expect(db.businessStorefrontLayout.findUnique).not.toHaveBeenCalled();
});

function block() {
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  return { started, release, pause: () => { start(); return released; } };
}

test('a second visitor after a remote reset starts a new read even on the worker still rendering the original', async () => {
  const { entries, client } = sharedStore();
  const a = worker(client);
  const b = worker(client);
  const db = database();
  const slow = block();
  db.businessStorefrontWidgetCatalog.findMany.mockImplementationOnce(slow.pause);
  const original = a.renderStorefront(db, shop);
  await slow.started;
  const oldTicket = entries.get(ticket);
  db.revision = 2;
  await b.invalidateCache(shop);
  expect(client.del).toHaveBeenCalledWith(payload, ticket);
  const later = a.renderStorefront(db, shop);
  slow.release([]);
  const [old, current] = await Promise.all([original, later]);
  expect(old.experience.welcome).toEqual({ version: 1, template: 'curtain', palette: 'logo', motion: 'reveal' });
  expect(current.experience.welcome).toEqual({ version: 1, template: 'signature', palette: 'brand', motion: 'settle' });
  expect(JSON.parse(entries.get(payload)).publishedAt).toBe(2);
  expect(entries.has(ticket)).toBe(false);
  expect(oldTicket).toBeTruthy();
  expect(db.businessStorefrontLayout.findUnique).toHaveBeenCalledTimes(2);
  const calls = client.eval.mock.calls.length;
  expect((await b.renderStorefront(db, shop)).publishedAt).toBe(2);
  expect(client.eval).toHaveBeenCalledTimes(calls + 1);
  expect(db.businessStorefrontLayout.findUnique).toHaveBeenCalledTimes(2);
});

test.each(['republished', 'removed', 'evicted'])('a queued write cannot recreate a %s shared snapshot', async mode => {
  const { entries, client } = sharedStore();
  const a = worker(client);
  const b = worker(client);
  const db = database();
  const write = block();
  const execute = client.eval.getMockImplementation();
  client.eval.mockImplementationOnce(execute).mockImplementationOnce(async (...args) => {
    await write.pause();
    return execute(...args);
  });
  const original = a.renderStorefront(db, shop);
  await write.started;
  if (mode === 'evicted') entries.clear();
  else await b.invalidateCache(shop);
  db.revision = 2;
  if (mode === 'republished') await b.renderStorefront(db, shop);
  write.release();
  await original;
  if (mode === 'republished') expect(JSON.parse(entries.get(payload)).publishedAt).toBe(2);
  else expect(entries.has(payload)).toBe(false);
  expect(a._memoryCache.size).toBe(0);
  expect((await a.renderStorefront(db, shop)).publishedAt).toBe(2);
});

test('a read that began with Redis offline never writes back to Redis on reconnection', async () => {
  const { entries, client } = sharedStore();
  const a = worker(client);
  const b = worker(client);
  const db = database();
  const slow = block();
  client.status = 'reconnecting';
  db.businessStorefrontWidgetCatalog.findMany.mockImplementationOnce(slow.pause);
  const original = a.renderStorefront(db, shop);
  await slow.started;
  db.revision = 2;
  client.status = 'ready';
  await b.renderStorefront(db, shop);
  slow.release([]);
  await original;
  expect(JSON.parse(entries.get(payload)).publishedAt).toBe(2);
  expect((await a.renderStorefront(db, shop)).publishedAt).toBe(2);
  expect(a._memoryCache.size).toBe(0);
});

test('a cold connection never blocks the first read or serves cached fallback after reconnecting', async () => {
  const { client } = sharedStore();
  const connection = block();
  client.status = 'wait';
  client.connect = jest.fn(() => {
    client.status = 'connecting';
    return connection.pause();
  });
  const service = worker(client);
  const db = database();
  expect((await service.renderStorefront(db, shop)).publishedAt).toBe(1);
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.eval).not.toHaveBeenCalled();
  db.revision = 2;
  client.status = 'ready';
  connection.release();
  expect((await service.renderStorefront(db, shop)).publishedAt).toBe(2);
  expect(service._memoryCache.size).toBe(0);
});

test.each(['wait', 'connecting', 'reconnecting'])('publish invalidates shared entries even while the publisher is %s', async status => {
  const { client, entries } = sharedStore();
  const service = worker(client);
  entries.set(payload, 'old');
  entries.set(ticket, 'pending');
  client.status = status;
  await service.invalidateCache(shop);
  expect(entries.size).toBe(0);
});

test('a Redis outage can reuse the fallback for at most five seconds', async () => {
  const { client } = sharedStore();
  const service = worker(client);
  const db = database();
  client.status = 'reconnecting';
  const clock = jest.spyOn(Date, 'now').mockReturnValue(10000);
  try {
    await service.renderStorefront(db, shop);
    db.revision = 2;
    clock.mockReturnValue(14999);
    expect((await service.renderStorefront(db, shop)).publishedAt).toBe(1);
    clock.mockReturnValue(15000);
    expect((await service.renderStorefront(db, shop)).publishedAt).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

test('simultaneous visitors sharing a ticket share one database read', async () => {
  const { client } = sharedStore();
  const service = worker(client);
  const db = database();
  const [one, two] = await Promise.all([service.renderStorefront(db, shop), service.renderStorefront(db, shop)]);
  expect(one).toEqual(two);
  expect(db.businessStorefrontLayout.findUnique).toHaveBeenCalledTimes(1);
  expect(client.eval).toHaveBeenCalledTimes(3);
  expect(service._memoryCache.size).toBe(0);
});

test('the memory fallback evicts the least recently used shop at the limit, even if all are live', async () => {
  const service = worker(null);
  const db = database();
  for (let i = 0; i < 100; i++) await service.renderStorefront(db, 'store' + i);
  await service.renderStorefront(db, 'store0');
  await service.renderStorefront(db, 'store100');
  expect(service._memoryCache.size).toBe(100);
  expect(service._memoryCache.has('storefront:render:store0')).toBe(true);
  expect(service._memoryCache.has('storefront:render:store1')).toBe(false);
  expect(db.businessStorefrontLayout.findUnique).toHaveBeenCalledTimes(101);
});
