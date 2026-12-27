const { deliveryReport } = require('../scripts/sms-delivery-report');
const env = { MOOLRE_ENV: 'production', MOOLRE_VAS_KEY: 'fixture' };
const a = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const b = 'bbbbbbbb-bbbb-cccc-dddd-111111111111';

test('status only, ignores other receipts and preserves zero and unknown', async () => {
    const request = jest.fn(async () => ({ ok: true, json: async () => ({
        code: 'ASMQ10', status: 1, data: [{ ref: 'other', delivered: 1 }, { ref: b, status: 1, sent: 1, delivered: 0 }],
    }) }));
    expect(await deliveryReport([a,b], env, request)).toEqual([
        { supportRef: a.slice(-12), status: null, sent: null, delivered: null },
        { supportRef: b.slice(-12), status: 1, sent: 1, delivered: 0 },
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe('https://api.moolre.com/open/sms/status');
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ type: 5, ref: [a,b] });
});
test('rejects partial references, missing keys and refused responses', async () => {
    const request = jest.fn(async () => ({ok:true,json:async()=>({status:0})}));
    await expect(deliveryReport([a.slice(-12)], env, request)).rejects.toThrow();
    await expect(deliveryReport([a], {}, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    await expect(deliveryReport([a], env, request)).rejects.toThrow();
});
