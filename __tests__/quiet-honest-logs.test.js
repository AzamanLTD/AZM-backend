'use strict';

// Log lines must explain a failure without publishing the request that failed,
// and must not repeat the same standing fact on every cycle.

const { serializeError } = require('../src/config/logger');
const logger = require('../src/config/logger');
const OracleModule = require('../services/oracleService');
const WithdrawalWorker = require('../workers/withdrawalReconciliationWorker');

const OracleService = OracleModule.OracleService || OracleModule;

const axiosError = () => Object.assign(new Error('Request failed with status code 429'), {
  isAxiosError: true, code: 'ERR_BAD_REQUEST',
  config: { method: 'post', baseURL: 'https://api.provider.test', url: '/pay?key=SECRETKEY', headers: { 'X-API-KEY': 'SECRETKEY' }, data: '{"phone":"0240000000"}' },
  request: { _header: 'X-API-KEY: SECRETKEY' },
  response: { status: 429, data: { phone: '0240000000' }, headers: {} },
});

describe('serializeError', () => {
  test('an HTTP failure keeps the call and status, never the keys or customer details', () => {
    const out = serializeError(axiosError());
    const line = JSON.stringify(out);
    expect(out).toMatchObject({ message: 'Request failed with status code 429', code: 'ERR_BAD_REQUEST', http: { method: 'POST', target: 'api.provider.test/pay', status: 429 } });
    expect(out.stack).toContain('Request failed');
    expect(line).not.toMatch(/SECRETKEY|0240000000/);
    expect(line.length).toBeLessThan(4000);
  });

  test('errors inside an AggregateError are cleaned too', () => {
    const line = JSON.stringify(serializeError(new AggregateError([axiosError()], 'all failed')));
    expect(line).toContain('api.provider.test/pay');
    expect(line).not.toMatch(/SECRETKEY|0240000000/);
  });

  test('ordinary errors are unchanged, and a missing one is safe', () => {
    const err = Object.assign(new Error('boom'), { code: 'P2022', meta: { column: 'x' } });
    expect(serializeError(err)).toMatchObject({ type: 'Error', message: 'boom', code: 'P2022', meta: { column: 'x' } });
    expect(serializeError(undefined)).toBeUndefined();
    expect(serializeError('text')).toBe('text');
  });
});

describe('standing facts are said once', () => {
  let spies;
  beforeEach(() => { spies = Object.fromEntries(['error', 'warn', 'info', 'debug'].map((l) => [l, jest.spyOn(logger, l).mockImplementation(() => {})])); });
  afterEach(() => jest.restoreAllMocks());
  const said = (level, text) => spies[level].mock.calls.filter((c) => c.some((a) => typeof a === 'string' && a.includes(text))).length;

  test('a switched-off rate provider and a price outage', async () => {
    const oracle = new OracleService({ globalSettings: { update: jest.fn() } });
    jest.spyOn(oracle, 'kotaniConfigState').mockReturnValue({ armed: false, state: 'CONFIG_DISABLED', detail: 'off' });
    const prices = jest.spyOn(oracle, 'fetchStablecoinUsdPrices').mockRejectedValue(axiosError());
    for (let i = 0; i < 3; i++) await oracle.fetchAndUpdateRates();
    expect(said('error', 'KOTANI_CONFIG_DISABLED')).toBe(1);
    expect(said('error', 'No valid Kotani')).toBe(0);
    expect(said('warn', 'stablecoin prices unavailable')).toBe(1);

    // After it recovers, the next outage is news again.
    prices.mockResolvedValueOnce({ tetherPrice: 1, usdcPrice: 1, daiPrice: 1 });
    await oracle.fetchAndUpdateRates();
    await oracle.fetchAndUpdateRates();
    expect(said('warn', 'stablecoin prices unavailable')).toBe(2);
  });

  test('a waiting withdrawal, until the set changes', async () => {
    const rows = [{ id: 1, status: 'PENDING' }];
    const worker = new WithdrawalWorker({ withdrawal: { findMany: jest.fn(async () => rows) } }, null, {});
    const each = jest.spyOn(worker, '_reconcileOne').mockResolvedValue();
    await worker._tick(); await worker._tick();
    expect(said('info', 'reconciling')).toBe(1);
    rows.push({ id: 2, status: 'PENDING' });
    await worker._tick();
    expect(said('info', 'reconciling')).toBe(2);
    expect(each).toHaveBeenCalledTimes(4); // the work itself still runs each time
  });
});
