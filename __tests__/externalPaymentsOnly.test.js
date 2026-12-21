'use strict';

const { externalPaymentsOnly } = require('../middleware/externalPaymentsOnly');

test('the phase one gate terminates the request without entering the legacy handler', () => {
    const next = jest.fn();
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    externalPaymentsOnly({}, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        code: 'EXTERNAL_PAYMENT_REQUIRED', success: false,
    }));
    expect(next).not.toHaveBeenCalled();
});

test('legacy peer writes stop after authentication while history and decline remain available', () => {
    const router = require('../routes/friendRoutes');
    for (const path of ['/transfer/send', '/transfer/request', '/transfer/:id/fulfill']) {
        const route = router.stack.find(layer => layer.route?.path === path).route;
        expect(route.stack[1].handle).toBe(externalPaymentsOnly);
    }
    for (const path of ['/transfer/history/:friendshipId', '/transfer/:id/decline']) {
        const route = router.stack.find(layer => layer.route?.path === path).route;
        expect(route.stack.map(layer => layer.handle)).not.toContain(externalPaymentsOnly);
    }
});
