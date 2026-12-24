/**
 * Texts through Moolre, against its documentation
 * (docs.moolre.com/api/sms/send, read 24 Dec 2026).
 */
jest.mock('axios');
jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const PHONE = '+233900123456';
const LIVE = {
    NODE_ENV: 'production', SMS_PROVIDER: 'moolre', MOOLRE_ENV: 'production', MOOLRE_VAS_KEY: 'test-vas-key',
    MOOLRE_API_KEY: 'test-private-money-key', MOOLRE_SMS_SENDER_ID: 'AZAMANTEST', OTP_HASH_SECRET: 'test-only-otp-digest-secret-32chars',
};
const NAMES = [...Object.keys(LIVE), 'MOOLRE_BASE_URL', 'MOOLRE_API_USER', 'REDIS_URL', 'SMS_FORCE_LIVE'];
const saved = {};
let axios;
let logger;

beforeEach(() => NAMES.forEach((k) => { saved[k] = process.env[k]; delete process.env[k]; }));
afterEach(() => NAMES.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }));

function service(env = {}) {
    Object.assign(process.env, LIVE, env);
    jest.resetModules();
    axios = require('axios');
    logger = require('../src/config/logger');
    return new (require('../services/smsService'))();
}

const accepted = { data: { status: 1, code: 'SMS01', message: 'Success', data: null, go: null } };

test('sends what Moolre documents, with the approved sender name and the SMS key only', async () => {
    const sms = service();
    axios.post.mockResolvedValue(accepted);
    const sent = await sms.sendSMS(PHONE, 'Your code is 123456');

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, body, options] = axios.post.mock.calls[0];
    expect(url).toBe('https://api.moolre.com/open/sms/send');
    expect(body).toEqual({
        type: 1,
        senderid: 'AZAMANTEST',
        messages: [{ recipient: '233900123456', message: 'Your code is 123456', ref: expect.any(String) }],
    });
    expect(options.headers).toEqual({ 'Content-Type': 'application/json', 'X-API-VASKEY': 'test-vas-key' });
    expect(sent).toMatchObject({ success: true, provider: 'moolre', status: 'sent', messageId: body.messages[0].ref });
});

test('the private money key is never used in place of the SMS key', async () => {
    const sms = service({ MOOLRE_VAS_KEY: '' });
    await expect(sms.sendSMS(PHONE, 'hello')).rejects.toMatchObject({ code: 'SMS_PROVIDER_MISCONFIGURED' });
    expect(axios.post).not.toHaveBeenCalled();
    expect(sms.unlockDeliverability()).toEqual({ available: false, reason: 'SMS_PROVIDER_MISCONFIGURED' });
});

test.each([
    ['a refusal in the envelope', () => Promise.resolve({ data: { status: 0, code: 'ASMS07', message: 'Unapproved Sender ID' } }), /ASMS07 Unapproved Sender ID/],
    ['a refusal as an HTTP error', () => Promise.reject(Object.assign(new Error('401'), { response: { data: { code: 'AIN01', message: 'Authentication Error' } } })), /AIN01 Authentication Error/],
    ['no answer', () => Promise.reject(new Error('timeout of 10000ms exceeded')), /timeout/],
    ['an answer that says nothing', () => Promise.resolve({ data: null }), /no reason given/],
])('%s is a failure with a reason, never a text sent', async (_name, answer, reason) => {
    const sms = service();
    axios.post.mockImplementation(answer);
    await expect(sms.sendSMS(PHONE, 'hello')).rejects.toMatchObject({ code: 'SMS_SEND_FAILED', message: expect.stringMatching(reason) });
});

test('neither the number nor the code reaches the log or the error', async () => {
    const sms = service();
    axios.post.mockResolvedValue({ data: { status: 0, code: 'ASMS01', message: 'Cannot reach 233900123456 with code 123456' } });
    const error = await sms.sendSMS(PHONE, 'Your code is 123456').catch((e) => e);
    const seen = error.message + JSON.stringify([logger.info, logger.warn, logger.error].map((l) => l.mock.calls));
    expect(seen).not.toContain('233900123456');
    expect(seen).not.toContain('123456');
});
