'use strict';

jest.mock('../src/config/logger', () => ({}));
const { getFollowing } = require('../services/businessFollowerService');
const { attachStoryState } = require('../services/marketplace/businessStoryStateService');

function page(stories) {
    return {
        businessFollower: { findMany: jest.fn(async () => ['a', 'b'].map(id => ({
            businessProfile: { id }, createdAt: new Date(0),
        }))) },
        story: { findMany: jest.fn(async () => stories) },
        storyView: { findMany: jest.fn(async () => [{ storyId: 3 }]) },
    };
}

const story = (id, time, businessProfileId = 'a') => ({
    id, businessProfileId, createdAt: new Date(time), expiresAt: new Date(Date.now() + 60000 + id),
    mediaUrl: 'https://cdn.example/' + id, userId: 99, caption: 'private', views: [{ viewerId: 5 }],
});

test('following uses the latest visible post even when an older one is unseen', async () => {
    const latest = story(3, 2);
    const db = page([story(1, 1), latest, story(2, 2)]);
    const rows = await getFollowing(db, { customerId: 42 });
    expect(db.businessFollower.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { customerId: 42 } }));
    expect(db.story.findMany).toHaveBeenCalledTimes(1);
    const { where, select } = db.story.findMany.mock.calls[0][0];
    expect(where).toEqual({
        businessProfileId: { in: ['a', 'b'] }, hiddenAt: null, audience: null,
        expiresAt: { gt: expect.any(Date) }, createdAt: { lte: expect.any(Date) },
        businessProfile: { isSuspended: false, followers: { some: { customerId: 42 } } },
    });
    expect(select).toEqual({ id: true, businessProfileId: true, createdAt: true, mediaUrl: true, expiresAt: true });
    expect(db.storyView.findMany).toHaveBeenCalledTimes(1);
    expect(db.storyView.findMany).toHaveBeenCalledWith({
        where: { storyId: { in: [1, 3, 2] }, viewerId: 42 }, select: { storyId: true },
    });
    expect(rows[0].storyState).toEqual({
        hasActiveStory: true, hasUnseenStory: true, latestStoryAt: latest.createdAt.toISOString(),
        latestMediaUrl: latest.mediaUrl, latestExpiresAt: latest.expiresAt.toISOString(),
    });
    expect(rows[1].storyState).toEqual({ hasActiveStory: false, hasUnseenStory: false, latestStoryAt: null });
});

test('a post expiring while views load no longer contributes a preview', async () => {
    const db = page([{ ...story(1, 1), expiresAt: new Date(2) }]);
    const rows = await getFollowing(db, { customerId: 42 });
    expect(rows[0].storyState).not.toHaveProperty('latestMediaUrl');
    expect(rows[0].storyState).not.toHaveProperty('latestExpiresAt');
});

test('missing identity never reads the following list', async () => {
    const db = page([]);
    expect(await getFollowing(db, {})).toEqual([]);
    expect(db.businessFollower.findMany).not.toHaveBeenCalled();
});

test.each([[42, false], [null, false], [null, true]])('listing remains metadata-only for viewer %s, preview %s', async (id, followingPreview) => {
    const db = page([story(1, 1)]);
    const rows = await attachStoryState(db, [{ id: 'a' }], id, { followingPreview });
    expect(db.story.findMany.mock.calls[0][0].select).not.toHaveProperty('mediaUrl');
    expect(rows[0].storyState).not.toHaveProperty('latestMediaUrl');
    expect(rows[0].storyState).not.toHaveProperty('latestExpiresAt');
});
