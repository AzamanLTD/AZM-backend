'use strict';
// =============================================================================
// Attempt budgets in PostgreSQL, for a server that runs without Redis.
//
// An attempt is counted by ONE statement on one row before the guess is
// compared, so any number of simultaneous guesses, on any number of servers,
// spend the same budget. A window starts with its first attempt and is not
// extended by later ones. All times come from the database clock.
//
// A failure here throws. The caller must refuse the guess: without the count
// it cannot know how many were already made.
// =============================================================================

class AttemptLimitStore {
    /** @param {import('@prisma/client').PrismaClient} prisma the primary client, never a read replica */
    constructor(prisma) {
        this.prisma = prisma;
    }

    /** Count one attempt. @returns {Promise<number>} attempts in this window, this one included */
    async count(key, windowMs) {
        const window = Number(windowMs) / 1000;
        const [held] = await this.prisma.$queryRaw`
            INSERT INTO "AttemptLimit" AS held ("key", "attempts", "windowEndsAt")
            VALUES (${key}, 1, clock_timestamp() + make_interval(secs => ${window}::double precision))
            ON CONFLICT ("key") DO UPDATE SET
                "attempts" = CASE WHEN held."windowEndsAt" <= clock_timestamp() THEN 1 ELSE held."attempts" + 1 END,
                "windowEndsAt" = CASE WHEN held."windowEndsAt" <= clock_timestamp()
                    THEN EXCLUDED."windowEndsAt" ELSE held."windowEndsAt" END
            RETURNING "attempts"`;
        return Number(held.attempts);
    }

    /** Attempts already made in the current window. */
    async used(key) {
        const [held] = await this.prisma.$queryRaw`
            SELECT "attempts" FROM "AttemptLimit" WHERE "key" = ${key} AND "windowEndsAt" > clock_timestamp()`;
        return held ? Number(held.attempts) : 0;
    }

    /** Takes back one counted attempt that turned out right; the wrong ones stay. */
    async giveBack(key) {
        await this.prisma.$executeRaw`UPDATE "AttemptLimit" SET "attempts" = "attempts" - 1 WHERE "key" = ${key} AND "attempts" > 0`;
    }

    /** A right answer gives the whole budget back. */
    async clear(key) {
        await this.prisma.$executeRaw`DELETE FROM "AttemptLimit" WHERE "key" = ${key}`;
    }

    /** Delete windows that have ended. */
    cleanUp() {
        return this.prisma.$executeRaw`DELETE FROM "AttemptLimit" WHERE "windowEndsAt" < clock_timestamp()`;
    }
}

module.exports = { AttemptLimitStore };
