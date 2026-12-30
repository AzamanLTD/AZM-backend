'use strict';

const { Prisma } = require('@prisma/client');
const { PosOrderError, tillDoor } = require('../businessOS/posOrderService');
const { isPresenceEnabled } = require('../presence/presenceFlag');
const { CONSENT_VERSION } = require('../presence/presenceService');
const { lockWorkAuthority } = require('../access/lockWorkAuthority');
const { AttemptLimitStore } = require('../attemptLimitStore');

const WINDOW_MS = 5 * 60 * 1000;

function unavailable() {
    throw new PosOrderError('Open Nearby at this branch or use a shopping code.', 'NEARBY_UNAVAILABLE', 409);
}

// Serialize opening, withdrawing and claiming at one outlet, including when
// there are no offers yet. No locks span a push or a wait for the customer.
async function atBranch(tx, locationId) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(7148, hashtext(${locationId}))`;
}

async function eligible(tx, locationId, businessProfileId, filter, mustOffer = true) {
    if (!await isPresenceEnabled(tx) || !(await tillDoor(tx, businessProfileId)).open) unavailable();
    // The till starts from opted-in sessions at this outlet. The only use of
    // the suffix is to narrow those rows. A duplicate must never pick a winner.
    return tx.$queryRaw`
        SELECT s.id, s."userId", s."expiresAt" AS "visitEnd", RIGHT(u."azamanId", 4) AS digits,
               n."basketId", n."expiresAt", t.status, t."expiresAt" AS "askEnd"
        FROM "PresenceSession" s
        JOIN "PresenceBeacon" b ON b.id = s."beaconId" AND b."businessProfileId" = s."businessProfileId"
            AND b."locationId" = s."locationId" AND b."isActive" AND b."retiredAt" IS NULL
        JOIN "BusinessLocation" l ON l.id = s."locationId" AND l."businessProfileId" = s."businessProfileId" AND l."isActive"
        JOIN "BusinessProfile" p ON p.id = s."businessProfileId" AND NOT p."isSuspended" AND NOT p."isPausedByOwner"
        JOIN "PresencePreference" pref ON pref."userId" = s."userId" AND pref."nearbyDiscovery" AND pref."consentVersion" >= ${CONSENT_VERSION}
        JOIN "User" u ON u.id = s."userId" AND NOT u."isDeleted" AND u."banStatus" = 'ACTIVE'
        LEFT JOIN "TillNearby" n ON n."sessionId" = s.id
        LEFT JOIN "TillBasket" t ON t.id = n."basketId"
        WHERE s."businessProfileId" = ${businessProfileId} AND s."locationId" = ${locationId}
          AND s.role = 'CUSTOMER' AND s.method = 'BEACON' AND s.signal = 'BEACON'
          AND s."endedAt" IS NULL AND s."expiresAt" > clock_timestamp()
          AND u."azamanId" ~ '^AZM-[0-9]{9}$'
          AND ${filter}
          ${mustOffer ? Prisma.sql`AND n."expiresAt" > clock_timestamp()
            AND (n."basketId" IS NULL OR (t.status = 'ASKING' AND t."expiresAt" > clock_timestamp()))` : Prisma.empty}
        LIMIT 2 FOR SHARE OF s, b, l, p, pref, u`;
}

async function preference(prisma, userId, sessionId, enabled) {
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 64 ||
        (enabled !== undefined && typeof enabled !== 'boolean')) unavailable();
    return prisma.$transaction(async tx => {
        const off = { nearby: { sessionId, enabled: false } };
        const session = await tx.presenceSession.findFirst({
            where: { id: sessionId, userId }, select: { locationId: true, businessProfileId: true },
        });
        if (!session) unavailable();
        await atBranch(tx, session.locationId);
        if (enabled === false) {
            const [old] = await tx.$queryRaw`DELETE FROM "TillNearby" WHERE "sessionId" = ${sessionId} RETURNING "basketId"`;
            if (old?.basketId) {
                const result = await tx.tillBasket.updateMany({
                    where: { id: old.basketId, customerId: userId, status: 'ASKING', connectedBy: 'PRESENCE' },
                    data: { status: 'CLOSED', closedBy: 'CUSTOMER' },
                });
                if (result.count) off.closed = await tx.tillBasket.findUnique({ where: { id: old.basketId } });
            }
            return off;
        }
        const [visit] = await eligible(tx, session.locationId, session.businessProfileId,
            Prisma.sql`s.id = ${sessionId} AND s."userId" = ${userId}`, false);
        if (!visit) unavailable();
        const active = visit.expiresAt > new Date() && (!visit.basketId ||
            (visit.status === 'ASKING' && visit.askEnd > new Date()));
        if (!active && !enabled) return off;
        const expiresAt = new Date(Math.min(visit.visitEnd.getTime(), active ? visit.expiresAt.getTime() : Date.now() + WINDOW_MS));
        if (!active) {
            // Keep cleanup bounded and opportunistic, without a new scheduled worker.
            await tx.$executeRaw`DELETE FROM "TillNearby" WHERE "sessionId" IN (
                SELECT "sessionId" FROM "TillNearby" WHERE "expiresAt" < now() - interval '1 minute'
                ORDER BY "expiresAt" LIMIT 50 FOR UPDATE SKIP LOCKED)`;
            await tx.$executeRaw`INSERT INTO "TillNearby" ("sessionId", "expiresAt") VALUES (${sessionId}, ${expiresAt})
                ON CONFLICT ("sessionId") DO UPDATE SET "expiresAt" = EXCLUDED."expiresAt", "basketId" = NULL`;
        }
        return { nearby: { sessionId, enabled: true, expiresAt, lastFour: visit.digits } };
    });
}

async function claim(prisma, { cashierId, locationId, businessProfileId, authority, digits, askMs, windowMs, maxAsks }) {
    const limits = new AttemptLimitStore(prisma);
    if (await limits.count(`till-nearby:branch:${locationId}`, windowMs) > 120) unavailable();
    try {
        const claimed = await prisma.$transaction(async tx => {
            await lockWorkAuthority(tx, { actor: { id: cashierId, role: authority?.role }, context: authority?.context,
                businessProfileId, locationId, method: 'POST', right: 'orders.manage', requireStored: true });
            await atBranch(tx, locationId);
            const matches = await eligible(tx, locationId, businessProfileId, Prisma.sql`RIGHT(u."azamanId", 4) = ${digits}`);
            const visit = matches[0];
            if (matches.length !== 1 || visit.userId === cashierId || visit.basketId) unavailable();
            if (await new AttemptLimitStore(tx).count(`till-ask:${businessProfileId}:${visit.userId}`, windowMs) > maxAsks) unavailable();
            const expiresAt = new Date(Math.min(Date.now() + askMs, visit.expiresAt.getTime(), visit.visitEnd.getTime()));
            const row = await tx.tillBasket.create({
                data: { businessProfileId, locationId, cashierId, customerId: visit.userId, connectedBy: 'PRESENCE', status: 'ASKING', expiresAt },
            });
            const changed = await tx.$executeRaw`UPDATE "TillNearby" SET "basketId" = ${row.id}
                WHERE "sessionId" = ${visit.id} AND "basketId" IS NULL AND "expiresAt" > clock_timestamp()`;
            if (changed !== 1) unavailable();
            return row;
        });
        // A busy shop is limited by unsuccessful searches, not completed requests.
        await limits.giveBack(`till-nearby:branch:${locationId}`).catch(() => {});
        return claimed;
    } catch (err) {
        if (err.code === 'WORK_ACCESS_CHANGED') throw new PosOrderError('Check your branch access.', err.code, 403);
        throw err;
    }
}

async function approve(prisma, asked, expiresAt) {
    return prisma.$transaction(async tx => {
        await atBranch(tx, asked.locationId);
        const [visit] = await eligible(tx, asked.locationId, asked.businessProfileId,
            Prisma.sql`n."basketId" = ${asked.id} AND s."userId" = ${asked.customerId}`);
        if (!visit) unavailable();
        const used = await tx.$executeRaw`DELETE FROM "TillNearby" WHERE "basketId" = ${asked.id} AND "expiresAt" > clock_timestamp()`;
        if (used !== 1) unavailable();
        await tx.tillBasket.updateMany({ where: { id: asked.id, status: 'ASKING', expiresAt: { gt: new Date() } }, data: { status: 'LIVE', expiresAt } });
    });
}

module.exports = { preference, claim, approve };
