'use strict';

jest.mock('../src/config/logger', () => ({ warn: jest.fn(), error: jest.fn() }));
const { previewAnnouncement, publishAnnouncement, remindFriend } = require('../controllers/memberNoticeController');

const title = 'New year 🎉';
const all = { audience: 'ALL', title, body: 'Welcome to Azaman.' };

function example() {
    const logs = [];
    const announce = jest.fn();
    const tx = {
        $queryRaw: jest.fn(async ([sql]) => sql.includes('Friendship') ? [{ requesterId: 6, addresseeId: 1 }] : []),
        $executeRaw: jest.fn(async () => 4),
        user: {
            count: jest.fn(async () => 4),
            findFirst: jest.fn(async ({ where }) => where.id === 1 ? { username: 'kojo77' } : { externalReceivingMethod: null }),
        },
        userBlock: { findFirst: jest.fn(), findMany: jest.fn(async () => []) },
        notification: { create: jest.fn(async ({ data }) => ({ id: 'notice-1', ...data })) },
        auditLog: {
            create: jest.fn(async ({ data }) => logs.push({ ...data, createdAt: new Date() })),
            findUnique: jest.fn(async ({ where }) => logs.find(row => row.id === where.id)),
            findFirst: jest.fn(async ({ where }) => logs.find(row => row.action === where.action && row.targetId === where.targetId)),
            count: jest.fn(async () => 0),
        },
    };
    tx.$transaction = jest.fn(async operation => operation(tx));
    const call = async (action, body, id = 1) => {
        let status = 200;
        const res = { status(s) { status = s; return res; }, json(data) { return { status, ...data }; } };
        return action({ user: { id }, body, params: { friendshipId: 'friends' },
            app: { get: key => key === 'prisma' ? tx : { announce } } }, res);
    };
    return { tx, logs, call, announce };
}

test('the admin previews active members and publishes plain emoji text just once', async () => {
    const { tx, call, logs } = example();
    const { campaignId } = await call(previewAnnouncement, all);
    expect(tx.user.count).toHaveBeenCalledWith({ where: { isDeleted: false, banStatus: 'ACTIVE' } });
    expect(logs[0].metadata).not.toHaveProperty('title');
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    const given = { ...all, campaignId };
    expect(await call(publishAnnouncement, given)).toMatchObject({ success: true, title, count: 4 });
    expect(await call(publishAnnouncement, given)).toMatchObject({ success: true, alreadyPublished: true, originalCount: 4, count: 0 });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual([title, all.body, 'ANNOUNCEMENT', false]);
    expect(logs[1]).toMatchObject({ actorId: 1, action: 'PUBLISH_ANNOUNCEMENT', targetId: campaignId });
});

test('the phone prompt has server text and links to setup, regardless of receiving methods', async () => {
    const { tx, call } = example();
    const draft = { ...all, audience: 'MISSING_PHONE' };
    const preview = await call(previewAnnouncement, draft);
    expect(preview.title).toBe('Verify your phone number');
    expect(tx.user.count.mock.calls[0][0].where).toEqual({
        isDeleted: false, banStatus: 'ACTIVE', OR: [{ phoneVerified: false }, { phoneNumber: null }, { phoneNumber: '' }],
    });
    await call(publishAnnouncement, { ...draft, campaignId: preview.campaignId });
    expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual([preview.title, preview.body, 'VERIFY_PHONE', true]);
});

test.each([{ ...all, link: '/evil' }, { ...all, body: ' ' }, { ...all, title: 'a'.repeat(101) }, { audience: 'other' }])(
    'invalid input cannot create a campaign %#', async input => {
        const { call, logs } = example();
        expect(await call(previewAnnouncement, input)).toMatchObject({ status: 400 });
        expect(logs).toEqual([]);
    });

test('review is specific to the admin, text, audience, time and current recipient count', async () => {
    const { call, logs, tx } = example();
    const { campaignId } = await call(previewAnnouncement, all);
    const given = { ...all, campaignId };
    const stale = { status: 409, code: 'REVIEW_REQUIRED' };
    expect(await call(publishAnnouncement, given, 2)).toMatchObject(stale);
    expect(await call(publishAnnouncement, { ...given, title: 'changed' })).toMatchObject(stale);
    expect(await call(publishAnnouncement, { ...given, audience: 'MISSING_PHONE' })).toMatchObject(stale);
    logs[0].createdAt = new Date(0);
    expect(await call(publishAnnouncement, given)).toMatchObject(stale);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    logs[0].createdAt = new Date();
    tx.$executeRaw.mockResolvedValueOnce(3);
    expect(await call(publishAnnouncement, given)).toMatchObject(stale);
    await expect(tx.$transaction.mock.results.at(-1).value).rejects.toMatchObject(stale);
    expect(logs).toHaveLength(1);
});

test('only the other friend is prompted with safe copy, after commit, regardless of client text or target', async () => {
    const { call, tx, announce } = example();
    expect(await call(remindFriend, { userId: 99, title: 'Injected' })).toEqual({ success: true, status: 200 });
    const [sql, id, actor] = tx.$queryRaw.mock.calls[0];
    expect(sql.join('')).toContain("status='ACCEPTED'");
    expect([id, actor]).toEqual(['friends', 1]);
    expect(tx.userBlock.findFirst.mock.calls[0][0].where.OR).toEqual([
        { blockerId: 1, blockedId: 6 }, { blockerId: 6, blockedId: 1 },
    ]);
    expect(tx.notification.create).toHaveBeenCalledWith({ data: {
        userId: 6, category: 'SYSTEM', title: 'Add your receiving details',
        body: expect.stringContaining('@kojo77 wants to send you money'), actionPayload: { type: 'ADD_RECEIVING_METHOD' },
    } });
    expect(announce).toHaveBeenCalledWith(expect.objectContaining({ userId: 6, pushBody: expect.not.stringContaining('kojo77') }));
    expect(await call(remindFriend)).toMatchObject({ status: 429, code: 'PHONE_REMINDER_LIMITED' });
    expect(tx.notification.create).toHaveBeenCalledTimes(1);
});

test.each([
    ['no accepted friendship', tx => tx.$queryRaw.mockResolvedValueOnce([]), 403],
    ['blocked either way', tx => tx.userBlock.findFirst.mockResolvedValueOnce({ id: 'block' }), 403],
    ['block check failed', tx => tx.userBlock.findFirst.mockRejectedValueOnce(new Error()), 503],
    ['inactive recipient', tx => tx.user.findFirst.mockResolvedValueOnce({ username: 'kojo77' }).mockResolvedValueOnce(null), 403],
    ['already added', tx => tx.user.findFirst.mockResolvedValueOnce({ username: 'kojo77' }).mockResolvedValueOnce({ externalReceivingMethod: { ownerId: 6 } }), 409],
    ['sender budget', tx => tx.auditLog.count.mockResolvedValueOnce(5), 429],
    ['recipient budget', tx => tx.auditLog.count.mockResolvedValueOnce(0).mockResolvedValueOnce(3), 429],
    ['failed commit', tx => tx.$transaction.mockRejectedValueOnce(new Error()), 503],
])('%s does not dispatch a reminder', async (_, change, status) => {
    const { call, tx, announce } = example();
    change(tx);
    expect(await call(remindFriend)).toMatchObject({ status, success: false });
    expect(tx.notification.create).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
});
