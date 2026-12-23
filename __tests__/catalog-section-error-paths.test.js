// =============================================================================
// controllers/catalogSectionController: a failure answers 500, it does not throw.
//
// The file's `logger` was declared inside a JSDoc comment, so it was never
// defined: every catch block threw a ReferenceError instead of logging and
// answering, and the request was left to whatever caught the rejection.
// Each handler here meets a database that fails on every call.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const logger = require('../src/config/logger');
const ctrl = require('../controllers/catalogSectionController');

const failing = () => {
    const fail = async () => { throw new Error('database unavailable'); };
    const model = new Proxy({}, { get: () => fail });
    return new Proxy({}, {
        get: (target, key) => {
            if (key === '$transaction') return fail;
            if (typeof key !== 'string' || key === 'then') return undefined;
            return model;
        },
    });
};

const res = () => {
    const r = { statusCode: 200, body: null };
    r.status = (code) => { r.statusCode = code; return r; };
    r.json = (body) => { r.body = body; return r; };
    return r;
};

const req = (method) => ({
    method,
    app: { get: () => failing() },
    user: { id: 9001, role: 'USER' },
    body: { name: 'Mains' },
    params: { sectionId: 'section-1', bizId: 'BIZ-000000001' },
    query: {},
});

beforeEach(() => logger.error.mockClear());

// The owner's own section routes (signed in) answer with the error's text.
test.each([
    ['createSection', 'POST'],
    ['listMySections', 'GET'],
    ['updateSection', 'PATCH'],
    ['deleteSection', 'DELETE'],
])('%s logs the failure and answers 500', async (handler, method) => {
    const r = res();
    await expect(ctrl[handler](req(method), r)).resolves.not.toThrow();
    expect(r.statusCode).toBe(500);
    expect(r.body).toEqual({ success: false, message: 'database unavailable' });
    expect(logger.error).toHaveBeenCalledWith(
        { err: expect.objectContaining({ message: 'database unavailable' }) },
        `[${handler}]`,
    );
});

// The public menu logs the real error and answers a generic message
// (public-read-error-paths covers it with the other public reads).
test('getPublicMenu logs the failure and answers 500 without the database text', async () => {
    const r = res();
    await expect(ctrl.getPublicMenu(req('GET'), r)).resolves.not.toThrow();
    expect(r.statusCode).toBe(500);
    expect(r.body).toEqual({ success: false, message: 'We could not load this menu. Try again.' });
    expect(logger.error).toHaveBeenCalledWith(
        { err: expect.objectContaining({ message: 'database unavailable' }) },
        '[getPublicMenu]',
    );
});
