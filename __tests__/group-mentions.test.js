'use strict';

const { bindMentions } = require('../services/chat/groupMentions');
const { edit } = require('../services/chat/messageActs');
const { visibleMessage } = require('../services/chat/messageView');

const member = (userId, username) => ({ userId, user: { username } });
const kofi = { userId: 4, handle: 'kofi' };

test('only active members with distinct handles bind, once per token in text order', async () => {
    const findMany = jest.fn().mockResolvedValue([
        member(1, 'Ama'), member(2, 'ama'), member(3, 'Esi'), member(4, 'Kofi'),
    ]);
    const text = '(@KOFI) @esi! @ama @kofi @absent. foo@ema.il @foo.net https://shop.test/(@hidden)';
    expect(await bindMentions({ groupMember: { findMany } }, 'g', text)).toEqual({
        mentionsV1: [kofi, { userId: 3, handle: 'esi' }],
    });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
        where: { groupId: 'g', removedAt: null, user: {
            isDeleted: false, username: { in: ['kofi', 'esi', 'ama', 'absent'], mode: 'insensitive' },
        } },
        select: { userId: true, user: { select: { username: true } } },
    });
});

test('an email, link, or unchanged legacy token never triggers a lookup or acquires a new identity', async () => {
    expect(await bindMentions({}, 'g', 'a@kofi.com https://site.test/@kofi')).toEqual({ mentionsV1: [] });
    expect(await bindMentions({}, 'g', 'Still @kofi!', { content: '@Kofi' })).toEqual({ mentionsV1: [] });
    expect(await bindMentions({}, 'g', '@kofi!', { metadata: { forwarded: true } })).toEqual({ mentionsV1: [] });
});

test('a caption edit preserves the original person, binds new tags and clears removals on ack and live delivery', async () => {
    const media = { width: 100, height: 200 };
    const row = {
        id: 'm', type: 'IMAGE', mediaUrl: '/uploads/chat/file', metadata: { mentionsV1: [kofi], media },
        groupId: 'g', senderId: 1, content: '@kofi', createdAt: new Date(),
    };
    const emit = jest.fn();
    const findMany = jest.fn(async ({ where }) => where.user ? [member(3, 'esi')] : [{ userId: 1 }]);
    const prisma = {
        groupMember: { findFirst: async () => ({}), findMany },
        groupMessage: { findUnique: async () => ({ ...row }), update: async ({ data }) => Object.assign(row, data) },
    };
    const change = (newContent) => edit({ prisma, io: { to: () => ({ emit }) } }, 1,
        { messageId: 'm', context: 'group', newContent });
    const mentionsV1 = [kofi, { userId: 3, handle: 'esi' }];
    expect(await change('Hi @KOFI and @esi')).toEqual({ ok: true, metadata: { mentionsV1 } });
    expect(findMany.mock.calls.filter(([q]) => q.where.user).map(([q]) => q.where.user.username.in)).toEqual([['esi']]);
    expect(visibleMessage(row).metadata).toEqual({ media, mentionsV1 });
    expect(visibleMessage({ ...row, deletedAt: new Date() })).not.toHaveProperty('metadata');
    expect(emit).toHaveBeenCalledWith('message_edited', expect.objectContaining({ metadata: { mentionsV1 } }));
    expect(await change('Hi')).toEqual({ ok: true, metadata: { mentionsV1: [] } });
    expect(row.metadata).toEqual({ media, mentionsV1: [] });
    expect(emit).toHaveBeenLastCalledWith('message_edited', expect.objectContaining({ metadata: { mentionsV1: [] } }));
});
