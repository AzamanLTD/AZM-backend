// services/dailyAllowance.js
// =============================================================================
// How much of something one person may do in a day, counted in units rather
// than in requests: phone numbers looked up, strangers' profiles opened.
//
// Counted in the shared store, so every server sees one count. When the store
// is missing or fails, this server counts by itself: never unlimited. The day
// starts with the person's first use.
// =============================================================================
'use strict';

const logger = require('../src/config/logger');
const { getRedis } = require('../src/lib/redisConnection');

const DAY_MS = 24 * 60 * 60 * 1000;

const ALLOWANCES = Object.freeze({
    // An address book, and some of it again.
    phoneNumbers: 3000,
    strangerProfiles: 100,
});

// Nothing is taken unless all of it fits.
const TAKE = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return 0 end
redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[3]) end
return 1
`;

const held = new Map(); // key -> { used, until }

function takeHere(key, amount, max, now = Date.now()) {
    if (held.size > 5000) for (const [k, e] of held) if (e.until <= now) held.delete(k);
    let entry = held.get(key);
    if (!entry || entry.until <= now) entry = { used: 0, until: now + DAY_MS };
    if (entry.used + amount > max) return false;
    entry.used += amount;
    held.set(key, entry);
    return true;
}

/** Takes `amount` of today's allowance; false when that much is not left. */
async function takeAllowance(name, userId, amount = 1) {
    const max = ALLOWANCES[name];
    if (!max) throw new Error(`No daily allowance named ${name}`);
    if (amount <= 0) return true;
    const key = `day:${name}:${userId}`;
    try {
        const redis = getRedis('default');
        if (redis) return Number(await redis.eval(TAKE, 1, key, String(amount), String(max), String(DAY_MS))) === 1;
    } catch (err) {
        logger.warn({ err: err.message, name }, '[daily-allowance] the shared store failed; counting on this server');
    }
    return takeHere(key, amount, max);
}

module.exports = { takeAllowance, ALLOWANCES, __forgetForTest: () => held.clear() };
