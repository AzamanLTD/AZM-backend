'use strict';
// =============================================================================
// One phone number belongs to one account: the last one that proved it.
//
// People change accounts, and networks give old numbers to new people. Whoever
// has just typed the code texted to a number holds it, so the number moves to
// that account and stops being verified on any other. Without this, one number
// found two people, and unlock codes and withdrawal texts for the older
// account kept going to somebody else's phone.
//
// The older account keeps the number as typed text, no longer verified. It is
// not signed out and nothing else about it changes.
// =============================================================================

const { hashPhone } = require('./phoneHash');

/**
 * Give a number that was just proved by code to one account.
 * @returns {Promise<{movedFrom: number[]}>} the accounts that held it before
 */
async function claimVerifiedPhone(prisma, userId, phoneNumber) {
    const phoneHash = hashPhone(phoneNumber);
    // A null hash would match every account that has none.
    if (!phoneHash) throw new Error('claimVerifiedPhone: not a phone number');
    return prisma.$transaction(async (tx) => {
        // Two accounts proving the same number moments apart take turns; without
        // this each could miss the other's unfinished write and both keep it.
        await tx.$queryRawUnsafe('SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended($1, 0))', `verified-phone:${phoneHash}`);
        const holders = await tx.user.findMany({
            where: { id: { not: userId }, OR: [{ phoneHash }, { phoneNumber, phoneVerified: true }] },
            select: { id: true },
        });
        const movedFrom = holders.map((u) => u.id);
        if (movedFrom.length > 0) {
            await tx.user.updateMany({
                where: { id: { in: movedFrom } },
                data: { phoneVerified: false, phoneHash: null },
            });
        }
        await tx.user.update({
            where: { id: userId },
            data: { phoneNumber, phoneVerified: true, phoneHash },
        });
        return { movedFrom };
    });
}

module.exports = { claimVerifiedPhone };
