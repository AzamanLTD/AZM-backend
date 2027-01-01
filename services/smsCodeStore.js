'use strict';
// =============================================================================
// Texted codes in PostgreSQL, for a server that runs without Redis.
//
// Every decision is ONE statement on one row, so PostgreSQL's row lock orders
// any number of simultaneous requests from any number of servers: a request
// that waited decides again on the row the winner left behind. Nothing here
// reads first and writes afterwards. The reads that follow a refusal only
// choose its wording.
//
// All times come from the database clock, so servers whose clocks differ still
// agree on when a code expires and when the next text may be sent.
//
// A row never holds a phone number or a code: keys and codes arrive as keyed
// digests (services/smsService.js). Any database failure is a refusal.
// =============================================================================

const logger = require('../src/config/logger');

const seconds = (ms) => Number(ms) / 1000;

class SmsCodeStore {
    /** @param {import('@prisma/client').PrismaClient} prisma the primary client, never a read replica */
    constructor(prisma) {
        this.prisma = prisma;
    }

    async _run(label, fn) {
        try {
            return await fn();
        } catch (err) {
            logger.error(
                { label, code: err?.meta?.code || err?.code || null, name: err?.name || null },
                '[SmsCodeStore] database failure, refusing'
            );
            const refusal = new Error('The verification store is unreachable right now. No code was accepted or issued.');
            refusal.code = 'OTP_STORE_UNAVAILABLE';
            throw refusal;
        }
    }

    /**
     * Take one turn to send: a gap since the last text and a cap per window.
     * Without a gap the last time is not compared: it is kept to the nearest
     * millisecond, so it can lie just ahead of a request in the same instant.
     * @returns {Promise<[number, string, number]>} [ok, reason, ms to wait]
     */
    reserveSend(key, { minIntervalMs, windowMs, maxPerWindow }) {
        const gap = seconds(minIntervalMs);
        const window = seconds(windowMs);
        return this._run('reserve', async () => {
            const taken = await this.prisma.$executeRaw`
                INSERT INTO "SmsCodeSendLimit" AS held ("key", "lastSentAt", "windowEndsAt", "sentInWindow")
                VALUES (${key}, clock_timestamp(), clock_timestamp() + make_interval(secs => ${window}::double precision), 1)
                ON CONFLICT ("key") DO UPDATE SET
                    "lastSentAt" = clock_timestamp(),
                    "sentInWindow" = CASE WHEN held."windowEndsAt" <= clock_timestamp() THEN 1 ELSE held."sentInWindow" + 1 END,
                    "windowEndsAt" = CASE WHEN held."windowEndsAt" <= clock_timestamp()
                        THEN clock_timestamp() + make_interval(secs => ${window}::double precision) ELSE held."windowEndsAt" END
                WHERE (${gap}::double precision = 0
                       OR held."lastSentAt" <= clock_timestamp() - make_interval(secs => ${gap}::double precision))
                  AND (held."windowEndsAt" <= clock_timestamp() OR held."sentInWindow" < ${maxPerWindow}::int)`;
            if (taken === 1) return [1, 'RESERVED', 0];
            if (gap === 0) return [0, 'LIMIT', 0];

            const [held] = await this.prisma.$queryRaw`
                SELECT CEIL(EXTRACT(EPOCH FROM ("lastSentAt" - clock_timestamp())) * 1000)::int + ${Math.round(minIntervalMs)}::int AS wait
                FROM "SmsCodeSendLimit" WHERE "key" = ${key}`;
            return held && held.wait <= 0 ? [0, 'LIMIT', 0] : [0, 'TOO_SOON', held ? held.wait : minIntervalMs];
        });
    }

    /** Keep a code. A newer code replaces the older one and starts its attempts again. */
    put(key, { codeHash, maxAttempts, ttlMs }) {
        const ttl = seconds(ttlMs);
        // Keep the database precision. A retry to the same number may
        // generate identical digits after the resend gap.
        return this._run('put', async () => {
            const [written] = await this.prisma.$queryRaw`
            INSERT INTO "SmsCode" ("key", "codeHash", "attempts", "maxAttempts", "expiresAt")
            VALUES (${key}, ${codeHash}, 0, ${maxAttempts}::int, clock_timestamp() + make_interval(secs => ${ttl}::double precision))
            ON CONFLICT ("key") DO UPDATE SET
                "codeHash" = EXCLUDED."codeHash", "attempts" = 0,
                "maxAttempts" = EXCLUDED."maxAttempts", "expiresAt" = EXCLUDED."expiresAt"
            RETURNING EXTRACT(EPOCH FROM "expiresAt")::text AS expiry`;
            return written.expiry;
        });
    }

    /**
     * Check a code: a right one is spent, a wrong one costs an attempt, and the
     * last wrong one ends the code. Clearing "codeHash" is what ends it, so a
     * second right answer waiting on the row finds nothing left to match.
     * @returns {Promise<[number, string, number]>} [ok, outcome, attempts left]
     */
    check(key, digest) {
        return this._run('check', async () => {
            const [decided] = await this.prisma.$queryRaw`
                UPDATE "SmsCode" SET
                    "attempts" = CASE WHEN "codeHash" = ${digest} THEN "attempts" ELSE "attempts" + 1 END,
                    "codeHash" = CASE WHEN "codeHash" = ${digest} OR "attempts" + 1 >= "maxAttempts" THEN NULL ELSE "codeHash" END
                WHERE "key" = ${key} AND "codeHash" IS NOT NULL
                  AND "attempts" < "maxAttempts" AND "expiresAt" > clock_timestamp()
                RETURNING ("codeHash" IS NULL) AS ended, ("maxAttempts" - "attempts")::int AS left`;
            if (decided) {
                // Only a right answer ends a code without using the last attempt.
                if (decided.ended) return decided.left > 0 ? [1, 'OK', 0] : [0, 'LOCKED', 0];
                return [0, 'WRONG', decided.left];
            }
            const [unspent] = await this.prisma.$queryRaw`
                SELECT 1 AS found FROM "SmsCode" WHERE "key" = ${key} AND "codeHash" IS NOT NULL`;
            return [0, unspent ? 'EXPIRED' : 'NOTFOUND', 0];
        });
    }

    /** Forget a code that was never sent. A newer code under the same key is left alone. */
    async discard(key, codeHash, expiry) {
        try {
            await this._run('discard', () => this.prisma.$executeRaw`
                DELETE FROM "SmsCode" WHERE "key" = ${key} AND "codeHash" = ${codeHash}
                  AND EXTRACT(EPOCH FROM "expiresAt") = ${expiry}::numeric`);
        } catch (_) { /* logged above; it must not hide why the text was not sent */ }
    }

    /**
     * Delete rows that can no longer decide anything. A limit row outlives its
     * window by an hour because its last send may still be holding the gap.
     */
    cleanUp() {
        return this._run('clean-up', async () => {
            const codes = await this.prisma.$executeRaw`
                DELETE FROM "SmsCode" WHERE "expiresAt" < clock_timestamp()`;
            const limits = await this.prisma.$executeRaw`
                DELETE FROM "SmsCodeSendLimit" WHERE "windowEndsAt" < clock_timestamp() - interval '1 hour'`;
            return { codes, limits };
        });
    }
}

module.exports = { SmsCodeStore };
