// =============================================================================
// A database or library error is never the text of a reply.
//
// The guard is mounted by configureMiddleware, as server.js does, in front of
// handlers that answer the way ours do: `message: err.message`.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { Prisma } = require('@prisma/client');
const { configureMiddleware } = require('../src/middleware/appMiddleware');
const { mountErrorHandlers } = require('../src/middleware/errorHandler');
const { isInternalText, PLAIN_MESSAGE } = require('../src/middleware/replyErrorGuard');
const logger = require('../src/config/logger');

const MISSING_COLUMN = '\nInvalid `prisma.businessProfile.findMany()` invocation in\n/opt/render/project/src/services/businessService.js:287:51\n\n→ 287 const fetched = await prisma.businessProfile.findMany(\nThe column `BusinessProfile.adAccentColor` does not exist in the current database.';

// Sends one reply through the real middleware stack.
async function reply(status, body, { isProduction = false } = {}) {
    const app = express();
    configureMiddleware(app, { IS_PRODUCTION: isProduction });
    app.get('/api/thing', (req, res) => res.status(status).json(body));
    mountErrorHandlers(app, { isProduction });
    return request(app).get('/api/thing?token=private').set('X-Forwarded-Proto', 'https').set('X-Request-Id', 'req-12345678');
}

beforeEach(() => { logger.error.mockClear(); logger.warn.mockClear(); });

describe('what libraries write is internal', () => {
    test.each([
        MISSING_COLUMN,
        'Invalid `tx.user.create()` invocation:\n\n\nUnique constraint failed on the fields: (`email`)',
        'Unique constraint failed on the fields: (`bizId`)',
        'Foreign key constraint failed on the field: `BusinessOrder_buyerId_fkey (index)`',
        'Foreign key constraint violated on the constraint: `BusinessOrder_buyerId_fkey`',
        'Raw query failed. Code: `42P01`. Message: `relation "ShopReceivingAccount" does not exist`',
        'relation "ShopReceivingAccount" does not exist',
        'column "adAccentColor" of relation "BusinessProfile" does not exist',
        'column b.accessEpoch does not exist',
        'invalid input value for enum "BusinessCategory": "FUEL"',
        'invalid input syntax for type uuid: "x"',
        'duplicate key value violates unique constraint "User_email_key"',
        'new row for relation "Wallet" violates check constraint "balance_nonneg"',
        'null value in column "userId" of relation "Wallet" violates not-null constraint',
        'syntax error at or near "FROM"',
        'permission denied for table "User"',
        "Can't reach database server at `ep-cool-1.eu.neon.tech:5432`",
        'Timed out fetching a new connection from the connection pool. More info: http://pris.ly/d/connection-pool',
        'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction.',
        'An operation failed because it depends on one or more records that were required but not found. No record was found for an update.',
        'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
        'canceling statement due to statement timeout',
        'Unknown argument `adAccentColor`. Available options are marked with ?.',
        "Cannot read properties of undefined (reading 'id')",
        "Cannot destructure property 'a' of 'b' as it is undefined.",
        'prisma.thing.findMany is not a function',
        'businessProfileId is not defined',
        'rows is not iterable',
        'Unexpected token < in JSON at position 0',
        'Unexpected end of JSON input',
        'Do not know how to serialize a BigInt',
        '[DecimalError] Invalid argument: abc',
        "Cannot find module '../services/x'",
        "ENOENT: no such file or directory, open '/opt/render/project/src/x.json'",
        'connect ECONNREFUSED 10.0.0.4:6379',
        'getaddrinfo ENOTFOUND api.provider.example',
        'socket hang up',
        'fetch failed',
        'Request failed with status code 401',
        'timeout of 15000ms exceeded',
        'Reached the max retries per request limit (which is 3). Refer to "maxRetriesPerRequest" option for details.',
        'ERR max requests limit exceeded. Limit: 500000, Usage: 500001.',
        'Error: boom\n    at handler (/app/x.js:1:2)',
        'postgresql://user:pw@host/db',
        'TATUM_API_KEY is not configured',
    ])('%j', (text) => expect(isInternalText(text, 500)).toBe(true));
});

describe('what we write is not', () => {
    test.each([
        'Insufficient balance.', 'Transaction not found.', 'Record not found.', 'This name is already taken.',
        'Invalid tip amount.', 'Invalid input: expected string, received undefined', 'The payment timed out. Try again.',
        'We could not load this store. Try again.', 'QR check-in is temporarily unavailable.', 'That table does not exist.',
        'Your connection was lost. Try again.', 'description must be max 500 chars.', 'NATIVE_GHS_WITHDRAWAL_DISABLED',
        'Effective SUPER_ADMIN authority is required to manage administrator roles.', 'FX rate unavailable.', '', null, undefined, 42,
    ])('%j', (text) => expect(isInternalText(text, 500)).toBe(false));

    // Every message a reply names outright, read from the source. A new
    // message that the rule would swallow fails here, before it ships.
    test('no message written in a reply in this codebase is taken for one', () => {
        const root = path.join(__dirname, '..');
        const files = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
            const file = path.join(dir, entry.name);
            if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(file);
            return entry.name.endsWith('.js') ? [file] : [];
        });
        const LITERAL = /\b(?:message|error|details|reason)\s*:\s*(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n]|\\.)*)`)/g;
        const taken = [];
        let read = 0;
        for (const file of ['controllers', 'routes', 'middleware', 'services', 'src'].flatMap(files)) {
            for (const [, single, double, template] of fs.readFileSync(path.join(root, file), 'utf8').matchAll(LITERAL)) {
                const text = (single ?? double ?? template).replace(/\$\{[^}]*\}/g, 'x').replace(/\\(.)/g, '$1');
                read += 1;
                if (isInternalText(text, 500)) taken.push(`${file}: ${text}`);
            }
        }
        expect(read).toBeGreaterThan(1000);
        // An unset server setting is for us, not for the client: the reply keeps
        // its code (PUBLIC_APP_URL_UNCONFIGURED) and the log keeps the sentence.
        expect(taken).toEqual([expect.stringMatching(/publicAppUrl\.js: PUBLIC_APP_URL is not configured/)]);
    });
});

describe('replies', () => {
    test.each([[false], [true]])('a 500 with a database error is a plain sentence (production: %s)', async (isProduction) => {
        const res = await reply(500, { success: false, message: MISSING_COLUMN }, { isProduction });
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, message: 'Something went wrong. Please try again.' });
    });

    test('a 4xx with database text is covered too, and keeps its status and code', async () => {
        const res = await reply(400, { success: false, code: 'P2002', field: 'email', message: 'Unique constraint failed on the fields: (`email`)' });
        expect(res.status).toBe(400);
        expect(res.body).toEqual({ success: false, code: 'P2002', field: 'email', message: PLAIN_MESSAGE });
        expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    test('what was wrong and where goes to the log, with the route but not its query', async () => {
        const res = await reply(500, { success: false, message: MISSING_COLUMN });
        expect(res.headers['x-request-id']).toBe('req-12345678');
        expect(logger.error).toHaveBeenCalledWith(
            { method: 'GET', path: '/api/thing', status: 500, internalText: ['Invalid `prisma.businessProfile.findMany()` invocation in /opt/render/project/src/services/businessService.js:287:51: The column `BusinessProfile.adAccentColor` does not exist in the current database.'] },
            'Internal error text kept out of a reply',
        );
    });

    test('the log does not get the password of a connection address', async () => {
        await reply(500, { message: 'cannot open postgresql://owner:s3cret@db.example/azaman' });
        expect(logger.error.mock.calls[0][0].internalText).toEqual(['cannot open postgresql://***@db.example/azaman']);
    });

    test.each([
        [500, { success: false, message: 'We could not load this store. Try again.' }],
        [503, { success: false, code: 'NATIVE_GHS_WITHDRAWAL_DISABLED', message: 'Native-GHS withdrawals are not enabled.' }],
        [409, { success: false, error: 'INSUFFICIENT_FUNDS', message: 'Insufficient balance.', shortBy: '4.20' }],
        [400, { success: false, errors: { fieldErrors: { name: ['Required'] } }, message: 'Check the form.' }],
        [404, null],
        [500, 'plain'],
        [400, ['a']],
    ])('our own %i reply is sent as it was: %j', async (status, body) => {
        const res = await reply(status, body);
        expect(res.status).toBe(status);
        expect(res.body).toEqual(body);
        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    test('nested explanations are cleaned, their codes and siblings kept', async () => {
        const res = await reply(500, {
            success: false,
            error: { code: 'ORDER_FAILED', message: MISSING_COLUMN, retryable: true },
            errors: [{ field: 'name', message: 'Too short.' }, { message: 'fetch failed' }],
            details: 'connect ECONNREFUSED 10.0.0.4:6379',
        });
        expect(res.body).toEqual({
            success: false,
            error: { code: 'ORDER_FAILED', message: PLAIN_MESSAGE, retryable: true },
            errors: [{ field: 'name', message: 'Too short.' }, { message: PLAIN_MESSAGE }],
            details: PLAIN_MESSAGE,
        });
    });

    test('a Prisma error object put in a reply does not send its model and column', async () => {
        const error = new Prisma.PrismaClientKnownRequestError('Invalid `prisma.x()` invocation', {
            code: 'P2022', clientVersion: '6', meta: { modelName: 'BusinessProfile', column: 'BusinessProfile.adAccentColor' },
        });
        const res = await reply(500, { success: false, error });
        expect(res.body).toEqual({ success: false, error: PLAIN_MESSAGE });
    });

    test('a person\'s own content, and any successful reply, is never touched', async () => {
        const chat = { success: false, message: 'Blocked.', data: { message: 'fetch failed, says prisma' } };
        expect((await reply(403, chat)).body).toEqual(chat);
        const ok = { success: true, message: 'fetch failed, says prisma' };
        expect((await reply(200, ok)).body).toEqual(ok);
    });

    test('the handler\'s own object is not altered, so an idempotent replay keeps what it stored', async () => {
        const body = Object.freeze({ success: false, error: Object.freeze({ message: 'fetch failed' }) });
        await reply(500, body);
        expect(body.error.message).toBe('fetch failed');
    });

    test('an error that reaches the global handler does not leak through its development details', async () => {
        const app = express();
        configureMiddleware(app, { IS_PRODUCTION: false });
        app.get('/x', () => { throw new Error(MISSING_COLUMN); });
        mountErrorHandlers(app, { isProduction: false });
        const res = await request(app).get('/x');
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ success: false, error: 'Internal Server Error', details: PLAIN_MESSAGE });
    });
});

test('the public business search answers a missing column with a plain sentence', async () => {
    const app = express();
    configureMiddleware(app, { IS_PRODUCTION: true });
    app.set('prisma', { businessProfile: { findMany: async () => { throw new Error(MISSING_COLUMN); } } });
    app.get('/api/business/search', require('../controllers/businessController').searchBusinesses);
    const res = await request(app).get('/api/business/search').set('X-Forwarded-Proto', 'https');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, message: PLAIN_MESSAGE });
});
