// =============================================================================
// Backup codes for the authenticator, without a database: how a typed code is
// read, and that a table which cannot be reached opens nothing and is not a
// wrong code.
// =============================================================================
'use strict';

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const logger = require('../src/config/logger');
const { readCode } = require('../services/signIn/backupCodes');
const { checkSignInCode } = require('../services/signIn/signInCode');
const { firstBackupCodes } = require('../controllers/backupCodesController');

test.each([
    ['ABCDE-FGHJK', 'ABCDEFGHJK'], ['abcde fghjk', 'ABCDEFGHJK'], ['  abcdefghjk ', 'ABCDEFGHJK'], ['ABCDE\u2013FGHJK', 'ABCDEFGHJK'],
    ['oil00-22222', '0110022222'], ['12345-67890', '1234567890'],
])('%s is read as a backup code', (typed, code) => expect(readCode(typed)).toBe(code));

test.each(['123456', '123 456', '', 'ABCDE-FGHJ', 'ABCDE-FGHJKM', 'ABCDE-FGHJ!', 'UUUUU-UUUUU', 'A'.repeat(1000), 1234567890, null, undefined, ['ABCDEFGHJK'], { $ne: '' }])(
    '%p is not', (typed) => expect(readCode(typed)).toBeNull(),
);

test('a table that cannot be reached is neither a right nor a wrong code, and the code is not logged', async () => {
    const prisma = { authenticatorBackupCodes: { findUnique: async () => { throw new Error('relation ABCDE-FGHJK does not exist'); } } };
    const app = { get: () => prisma };
    await expect(checkSignInCode(app, { id: 1, twoFactorSecret: 'S' }, 'ABCDE-FGHJK')).rejects.toMatchObject({ code: 'TOTP_CLAIM_STORE_UNAVAILABLE' });
    expect(JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls])).not.toContain('ABCDE');
});

test('an authenticator code never reads the backup codes', async () => {
    // No such table on this client: reading it would throw.
    const prisma = { totpStepClaim: { create: jest.fn() } };
    expect(await checkSignInCode({ get: () => prisma }, { id: 1, twoFactorSecret: 'JBSWY3DPEHPK3PXP' }, 'abcdef')).toEqual({ ok: false, guess: true });
});

test('a first set that could not be saved is said, and an older client is not given one', async () => {
    const prisma = { authenticatorBackupCodes: { upsert: jest.fn(async () => { throw new Error('down'); }) } };
    expect(await firstBackupCodes(prisma, { userId: 1, secret: 'S', wanted: true })).toEqual({ backupCodes: null });
    expect(await firstBackupCodes(prisma, { userId: 1, secret: 'S', wanted: undefined })).toEqual({});
    expect(prisma.authenticatorBackupCodes.upsert).toHaveBeenCalledTimes(1);
});

test('only sign-in and resetting a forgotten password or PIN accept a backup code: every other check asks the authenticator itself', () => {
    const uses = [];
    for (const dir of ['controllers', 'middleware', 'routes', 'services']) {
        for (const file of fs.readdirSync(path.join(__dirname, '..', dir), { recursive: true })) {
            if (!String(file).endsWith('.js')) continue;
            const source = fs.readFileSync(path.join(__dirname, '..', dir, String(file)), 'utf8');
            if (/checkSignInCode\(|useBackupCode\(/.test(source)) uses.push(`${dir}/${String(file).replace(/\\/g, '/')}`);
        }
    }
    expect(uses.sort()).toEqual(['controllers/authController.js', 'controllers/ssoController.js', 'services/signIn/backupCodes.js', 'services/signIn/passwordReset.js', 'services/signIn/pinReset.js', 'services/signIn/signInCode.js']);
});
