'use strict';

// Whose name is on an account: how names compare, and what the lookup makes of
// each recorded answer of Moolre. Nothing is sent anywhere.

const { sameName } = require('../services/accountNameMatch');
const { MoolreNameLookup } = require('../services/moolreNameLookup');
const MoolreCollectionService = require('../services/moolreCollectionService');

describe('comparing names by their words', () => {
    test.each([
        ['MAKOLA TRADING CO', 'Makola Trading Company Ltd'],
        ['Mensah Kofi', 'KOFI MENSAH'],
        ['KOFI M', 'Kofi Mensah'],
        ['K MENSAH', 'Kofi Mensah'],
        ['Kofi Yaw Mensah', 'Kofi Mensah'],
        ['MR. KOFI MENSAH', 'Kofi Mensah'],
        ['ABENA ESI OWUSU-ANSAH', 'Abena Owusu Ansah'],
        ['Adjoa Boatéma', 'ADJOA BOATEMA'],
        ['MAKOLA ENTERPRISE', 'Makola Ventures'],
        ["Ama's Kitchen", 'AMAS KITCHEN'],
    ])('%s is %s', (a, b) => { expect(sameName(a, b)).toBe(true); expect(sameName(b, a)).toBe(true); });

    test.each([
        ['KOFI M', 'Ama Mensah'],
        ['KOFI MENSAH', 'Kofi Boateng'],
        ['MENSAH', 'Kofi Mensah'],
        ['K M', 'Kofi Mensah'],
        ['KOFI MENSAH', 'Mensah Ventures'],
        ['Enterprise Ltd', 'Ventures Ltd'],
        ['', 'Kofi Mensah'],
        ['K*** M*****', 'Kofi Mensah'],
        [null, null],
    ])('%s is not %s', (a, b) => { expect(sameName(a, b)).toBe(false); });
});

describe('the lookup', () => {
    const set = (env) => { for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
    const NAMES = ['MOOLRE_API_USER', 'MOOLRE_API_KEY', 'MOOLRE_ACCOUNT_NUMBER', 'MOOLRE_NAME_LOOKUP', 'MOOLRE_PROVIDER', 'MOOLRE_ENV', 'MOOLRE_BASE_URL'];
    const before = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
    afterEach(() => set(before));

    const answering = (status, data) => {
        const http = { request: jest.fn(async () => ({ status, data })) };
        return { http, lookup: new MoolreNameLookup({ apiUser: 'u', apiKey: 'k', accountNumber: '100', baseUrl: 'https://moolre.test', http }) };
    };

    test('has its own switch, apart from taking payments', () => {
        set({ MOOLRE_API_USER: 'u', MOOLRE_API_KEY: 'k', MOOLRE_ACCOUNT_NUMBER: '100', MOOLRE_PROVIDER: 'MOCK', MOOLRE_NAME_LOOKUP: undefined });
        expect(new MoolreNameLookup().isOn()).toBe(true);
        expect(new MoolreCollectionService().providerMode).toBe('MOCK');
        set({ MOOLRE_NAME_LOOKUP: 'off' });
        expect(new MoolreNameLookup().isOn()).toBe(false);
        set({ MOOLRE_NAME_LOOKUP: undefined, MOOLRE_ACCOUNT_NUMBER: undefined });
        expect(new MoolreNameLookup().isOn()).toBe(false);
        set({ MOOLRE_ACCOUNT_NUMBER: '100', MOOLRE_API_KEY: 'mock' });
        expect(new MoolreNameLookup().isOn()).toBe(false);
    });

    test('asks as documented, for each network', async () => {
        const { http, lookup } = answering(200, { status: 1, code: 'AVD01', data: ' KOFI  MENSAH ' });
        await expect(lookup.nameOn({ channel: 'AIRTELTIGO', receiver: '0270000000' })).resolves.toBe('KOFI MENSAH');
        const sent = http.request.mock.calls[0][0];
        expect(sent).toMatchObject({ method: 'POST', url: 'https://moolre.test/open/transact/validate' });
        expect(sent.headers).toMatchObject({ 'X-API-USER': 'u', 'X-API-KEY': 'k' });
        expect(sent.headers).not.toHaveProperty('X-API-PUBKEY');
        expect(sent.data).toEqual({ type: 1, receiver: '0270000000', channel: 'AT', currency: 'GHS', accountnumber: '100' });
        await lookup.nameOn({ channel: 'MTN', receiver: '0240000000' });
        expect(http.request.mock.calls[1][0].data.channel).toBe('MTN');
        await lookup.nameOn({ channel: 'BANK', receiver: '1234567890', bankCode: '300304' });
        expect(http.request.mock.calls[2][0].data).toMatchObject({ channel: 'BANK', sublistid: '300304' });
    });

    test.each([
        ['an answer', 200, { status: 0, code: 'AVD02', message: 'Account not found' }],
        ['HTTP 400', 400, { status: 0, code: 'AVD02', message: 'Account not found' }],
        ['a bare HTTP 400', 400, ''],
    ])('an unknown account, said as %s, is not a fault', async (_, status, data) => {
        await expect(answering(status, data).lookup.nameOn({ channel: 'MTN', receiver: '0240000000' })).resolves.toBeNull();
    });

    test.each([
        ['a refused key', 401, { status: 0, message: 'Invalid key' }],
        ['a broken server', 500, { status: 0 }],
        ['no name', 200, { status: 1, data: { name: 'x' } }],
        ['a number for a name', 200, { status: 1, data: '0240000000' }],
        ['nothing at all', 200, null],
    ])('%s is never read as "not found" or as a name', async (_, status, data) => {
        await expect(answering(status, data).lookup.nameOn({ channel: 'MTN', receiver: '0240000000' }))
            .rejects.toMatchObject({ code: 'NAME_LOOKUP_UNAVAILABLE' });
    });

    test('a bank says no such account only in so many words', async () => {
        const ask = (status, data) => answering(status, data).lookup.nameOn({ channel: 'BANK', receiver: '1234567890', bankCode: '1' });
        await expect(ask(200, { status: 0, code: 'AVD02' })).resolves.toBeNull();
        await expect(ask(400, { status: 0, message: 'sublistid is not allowed' })).rejects.toMatchObject({ code: 'NAME_LOOKUP_UNAVAILABLE' });
    });

    test('a dead line is unavailable, and the banks are kept', async () => {
        const down = new MoolreNameLookup({ apiUser: 'u', apiKey: 'k', accountNumber: '1', http: { request: async () => { throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); } } });
        await expect(down.nameOn({ channel: 'MTN', receiver: '0240000000' })).rejects.toMatchObject({ reason: 'NO_ANSWER' });
        const { http, lookup } = answering(200, { status: 1, data: [{ code: 300304, name: 'GCB  Bank' }, { name: 'no code' }] });
        await expect(lookup.banks()).resolves.toEqual([{ code: '300304', name: 'GCB Bank' }]);
        await lookup.banks();
        expect(http.request).toHaveBeenCalledTimes(1);
        await expect(answering(200, { data: [] }).lookup.banks()).rejects.toMatchObject({ reason: 'NO_BANKS' });
    });
});

test('personal name checks work independently of collection and respect the lookup switch', async () => {
    const { MomoNameLookupService } = require('../services/momoNameLookupService');
    const lookup = { isOn: () => true, nameOn: jest.fn().mockResolvedValue('AMA MENSAH'), baseUrl: 'https://api.moolre.com' };
    const service = new MomoNameLookupService(lookup);
    const input = { provider: 'AT', phoneNumber: '+233244123456' };
    expect(await service.resolveName(input)).toEqual({ ok: true, name: 'AMA MENSAH', provider: 'AIRTELTIGO', msisdn: '0244123456' });
    expect(lookup.nameOn).toHaveBeenCalledWith({ channel: 'AIRTELTIGO', receiver: '0244123456' });
    lookup.isOn = () => false;
    expect((await service.resolveName(input)).ok).toBe(false);
    expect(lookup.nameOn).toHaveBeenCalledTimes(1);
});

describe('saved MoMo lookup HTTP errors', () => {
    const { lookup } = require('../controllers/savedMomoController');
    const check = async (body) => {
        const service = { mode: 'OFF', resolveName: jest.fn() };
        const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
        await lookup({ body, app: { get: () => service } }, res);
        expect(service.resolveName).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
        return res.status.mock.calls[0][0];
    };

    test('missing lookup details are a client error', async () => {
        expect(await check({})).toBe(400);
    });

    test('an unavailable provider never returns a made-up account name', async () => {
        expect(await check({ provider: 'MTN', phoneNumber: '0240000000' })).toBe(503);
    });
});
