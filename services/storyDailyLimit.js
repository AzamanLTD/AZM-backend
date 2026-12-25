// services/storyDailyLimit.js
// =============================================================================
// How many stories that sell something one business may post in one day.
//
// The number is the setting 'story.productsPerDay' (orderExpirySettingsService):
// one for everybody, changed in the admin portal, with its start value in the
// code when no row exists or the row cannot be read. A business may be given
// its own number there.
//
// The day is the day in Accra. StorySellingDay keeps the count by itself, so
// deleting a story gives nothing back. A story without items never comes here.
// =============================================================================
'use strict';

const settings = require('./orderExpirySettingsService');
const { accraNow } = require('./storeClosureService');
const { StoryError } = require('./storyError');

const SETTING = 'story.productsPerDay';
const DAY_MS = 24 * 60 * 60 * 1000;

// Ghana keeps UTC all year, so its midnight is midnight UTC.
const dayOf = (now) => new Date(`${accraNow(now).date}T00:00:00.000Z`);

const allowance = (limit, used, day) => ({
    limit, used, left: Math.max(0, limit - used), opensAt: new Date(day.getTime() + DAY_MS),
});

/** { limit, used, left, opensAt } for this business today. */
async function sellingToday(prisma, businessProfileId, now = new Date()) {
    const day = dayOf(now);
    const [limit, row] = await Promise.all([
        settings.resolveCount(prisma, SETTING, businessProfileId),
        prisma.storySellingDay.findUnique({ where: { businessProfileId_day: { businessProfileId, day } } }),
    ]);
    return allowance(limit, row ? row.posted : 0, day);
}

function refusal(today) {
    const stories = today.limit === 1 ? '1 story with products is' : `${today.limit} stories with products are`;
    const error = new StoryError(409, 'STORY_LIMIT_REACHED',
        `${stories} allowed in one day, and this shop has posted them. The next one can go up after midnight. You can still post a story without products.`);
    return Object.assign(error, { today });
}

/** Refuses when nothing is left today. Asked before a file is uploaded. */
async function requireRoom(prisma, businessProfileId, now = new Date()) {
    const today = await sellingToday(prisma, businessProfileId, now);
    if (today.left === 0) throw refusal(today);
}

/**
 * Takes one of today's places and runs `write(tx)` in the same transaction: both
 * happen or neither does. The database compares and adds in one statement, so
 * two phones posting at once cannot both take the last place.
 */
async function withPlace(prisma, businessProfileId, write, now = new Date()) {
    const day = dayOf(now);
    // Outside the transaction: a failed read would end it.
    const limit = await settings.resolveCount(prisma, SETTING, businessProfileId);
    return prisma.$transaction(async (tx) => {
        await tx.storySellingDay.createMany({ data: [{ businessProfileId, day, posted: 0 }], skipDuplicates: true });
        const { count } = await tx.storySellingDay.updateMany({
            where: { businessProfileId, day, posted: { lt: limit } }, data: { posted: { increment: 1 } },
        });
        if (count === 0) throw refusal(allowance(limit, limit, day));
        return write(tx);
    });
}

module.exports = { SETTING, sellingToday, requireRoom, withPlace };
