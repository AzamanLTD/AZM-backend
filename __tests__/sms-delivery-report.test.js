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

const { recordAccepted, recent, check } = require('../services/smsDelivery');
test('only the dispatch identifier is stored and only the suffix is listed', async () => {
    const create = jest.fn();
    const db = { auditLog: { create, findMany: async () => [{id:b,targetId:a,createdAt:'today'}] } };
    const result = { provider:'moolre', messageId:a, otp:'123456', phone:'0240000000' };
    await recordAccepted(db,{...result,mocked:true});
    await recordAccepted(db,result);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toEqual({action:'SMS_CODE_ACCEPTED',targetType:'SMS_DISPATCH',targetId:a});
    const response = await recent({app:{get:()=>db}}, {set:jest.fn(),json:v=>v});
    expect(response.items).toEqual([{id:b,supportRef:a.slice(-12),recordedAt:'today'}]);
});
test('a missing dispatch does not cause a provider call',async()=>{
    const res={set:jest.fn(),status:jest.fn().mockReturnThis(),json:jest.fn()};
    await check({app:{get:()=>({auditLog:{findFirst:async()=>null}})},body:{id:a}},res);
    expect(res.status).toHaveBeenCalledWith(404);
});

test('history retains the latest report without exposing the full reference or extra metadata',async()=>{
    const rows = [
        {id:a, targetId:b, action:'SMS_STATUS_CHECKED', metadata:{delivered:0, extra:'private'}, createdAt:'now'},
        {id:b, targetId:b, action:'SMS_CODE_ACCEPTED', createdAt:'before'},
    ];
    const response = await recent({app:{get:()=>({auditLog:{findMany:async()=>rows}})}}, {set:jest.fn(),json:v=>v});
    expect(response.items).toEqual([{id:a,supportRef:b.slice(-12),delivered:0,recordedAt:'now'}]);
});
