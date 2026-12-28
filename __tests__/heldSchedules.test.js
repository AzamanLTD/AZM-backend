'use strict';

const schedules = require('../src/workers/heldSchedules');

test('the records release creates no held-money queues, timers or tick handlers', async () => {
    const register = jest.fn();
    const mayStart = jest.fn();
    const build = jest.fn();
    const held = schedules(register, mayStart);
    expect(held.status).toBe('deferred_by_phase');
    for (const name of ['smart-route', 'payout-batch', 'azm-auction']) {
        await held.register(name, '60000', build);
    }
    expect(register).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect(mayStart).not.toHaveBeenCalled();
});

test('a capable release builds once and rechecks permission for each tick', async () => {
    jest.resetModules();
    jest.doMock('../services/moneyPhase', () => ({ PHASE: { HOLDS: 3 }, HIGHEST: 3 }));
    const register = jest.fn();
    const mayStart = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const tick = jest.fn();
    const build = jest.fn(() => tick);
    const held = require('../src/workers/heldSchedules')(register, mayStart);
    await held.register('smart-route', '60000', build);
    expect(held.status).toBe('running');
    expect(register).toHaveBeenCalledWith('smart-route', '60000', expect.any(Function));
    const run = register.mock.calls[0][2];
    await run();
    expect(tick).not.toHaveBeenCalled();
    await run();
    await run();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(1);
});
