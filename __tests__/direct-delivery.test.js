'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { recordDirectDelivery, withDirectDelivery } = require('../services/chat/directDelivery');
const { issueTokenPair, rotateRefreshToken } = require('../services/authTokenService');
const { sessionHandle } = require('../services/sessionHandle');
const { createStore } = require('../test-support/storeRewardsPrismaStub');

test('only the server carries device identity across renewals of the same sign-in', async () => {
    const user = { id: 7, username: 'ama', role: 'USER', tokenVersion: 0, banStatus: 'ACTIVE' };
    const db = createStore({ user: [user] });
    const meta = { chatDeviceId: 'another-device' };
    const phone = await issueTokenPair(db, user, meta);
    const tablet = await issueTokenPair(db, user, meta);
    const once = await rotateRefreshToken(db, phone.refreshToken, meta);
    const twice = await rotateRefreshToken(db, once.refreshToken, meta);
    const held = (pair) => db.tables.refreshToken.find((t) => t.id === pair.refreshToken);
    expect(held(twice).chatDeviceId).toBe(sessionHandle(phone.refreshToken));
    expect(held(tablet).chatDeviceId).toBeFalsy();
    expect(JSON.stringify(twice)).not.toContain(held(twice).chatDeviceId);
    expect(await rotateRefreshToken(db, once.refreshToken)).toBeNull();
});

test('two signed-in phones and a repeated receipt keep one message and two deliveries', () => {
    const probe = path.join(__dirname, '../test-support/direct-delivery-pglite-run.js');
    const out = execFileSync(process.execPath, [probe], { encoding: 'utf8', timeout: 60000 });
    expect(out).toContain('Device receipts passed');
});

test.each([[], [''], ['a', {}], Array(21).fill('a'), ['a'.repeat(129)], ['a\0b']])(
    'invalid receipt batch %# does not touch storage', async (...items) => {
        const db = { $transaction: jest.fn() };
        await recordDirectDelivery(db, null, { user: { id: 7 }, data: { sid: 's' } },
            { friendshipId: 'f', messageIds: items });
        expect(db.$transaction).not.toHaveBeenCalled();
    },
);

test('history reconciles only the sender’s outstanding ticks and exposes no device data', async () => {
    const sent = { id: 'a', senderId: 2, receiverId: 7, status: 'sent' };
    const others = [
        { ...sent, id: 'b', isRead: true },
        { ...sent, id: 'c', senderId: 7, receiverId: 2 },
        { ...sent, id: 'd', deletedAt: new Date() },
        { ...sent, id: 'e', receiverId: 8 },
    ];
    const findMany = jest.fn(async () => [{ messageId: 'a', deviceId: 'sensitive' }]);
    const db = { directDeviceDelivery: { findMany } };
    expect(await withDirectDelivery(db, 2, 7, [sent, ...others])).toEqual([{ ...sent, status: 'delivered' }, ...others]);
    expect(findMany).toHaveBeenCalledWith({
        where: { messageId: { in: ['a'] }, userId: 7 },
        select: { messageId: true }, distinct: ['messageId'],
    });
    expect(sent.status).toBe('sent');
    for (const userId of [2, 7]) {
        db.privacyChoice = { findMany: async () => [{ userId, readMarks: false }] };
        expect(await withDirectDelivery(db, 2, 7, [sent])).toEqual([sent]);
    }
    delete db.privacyChoice;
    db.userBlock = { findMany: async () => [{ blockerId: 7 }] };
    expect(await withDirectDelivery(db, 2, 7, [sent])).toEqual([sent]);
    expect(await withDirectDelivery({}, 2, 7, [sent])).toEqual([sent]);
});
