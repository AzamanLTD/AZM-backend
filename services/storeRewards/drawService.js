// services/storeRewards/drawService.js
// =============================================================================
// The weekly "lucky customer" draw.
//
// Entries come from real activity: one per qualifying paid order in the draw
// week, capped per customer by a platform limit, so a heavy buyer cannot own
// the draw. The pick is seeded and repeatable: the seed, its hash, the full
// entry list and the winners are stored, and verifyDraw() re-runs it.
//
// The prize is one of the business's own vouchers (a reward marked as a draw
// prize), funded by the business, within a weekly budget that both the
// business and the platform cap. A winner is a voucher in their wallet, not
// money. Nobody is ranked, and a winner is named to others by username only
// if they chose to be.
//
// This is a service function, an admin route, and the hourly job in
// workers/storeRewardsWorker.js (a repeat for a closed week returns the stored
// draw, so running it hourly is safe).
// =============================================================================
'use strict';

const crypto = require('crypto');
const { StoreRewardsError, getLimits } = require('./limits');
const engine = require('./engine');
const { programState, exclusionReason, qualifyingOrders, issueGrant, isUniqueViolation } = require('./progressService');

const DAY_MS = 86400000;

/**
 * Run (or return) the draw for one business and one closed week.
 *   weekKey: the Monday ("YYYY-MM-DD") of the week; default the last closed week.
 *   seed: optional, for a re-run or a test; default a fresh random seed.
 */
async function runWeeklyDraw(prisma, { businessProfileId, weekKey = null, actorUserId = null, seed = null, now = new Date() }) {
    const [limits, program, biz] = await Promise.all([
        getLimits(prisma),
        prisma.storeRewardProgram.findUnique({ where: { businessProfileId } }),
        prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, kybStatus: true } }),
    ]);
    if (!biz || !program) throw new StoreRewardsError('PROGRAM_NOT_FOUND', 'This business has no rewards program.', 404);
    if (programState(program, limits, biz.kybStatus, now) !== 'ACTIVE') throw new StoreRewardsError('PROGRAM_NOT_ACTIVE', 'The rewards program is not active.', 409);
    if (!program.drawEnabled) throw new StoreRewardsError('DRAW_OFF', 'This business has not switched the weekly draw on.', 409);

    const tz = program.timezone;
    const key = weekKey || engine.lastClosedWeekKey(now, tz);
    if (!engine.isMondayKey(key)) throw new StoreRewardsError('INVALID_WEEK', 'weekKey must be the Monday of the week, as YYYY-MM-DD.', 400);
    const { start, end } = engine.weekBounds(key, tz);
    if (end > now) throw new StoreRewardsError('WEEK_NOT_CLOSED', 'That week has not finished yet.', 409);

    const existing = await prisma.storeRewardDraw.findUnique({ where: { businessProfileId_weekKey: { businessProfileId, weekKey: key } } });
    if (existing) return { draw: presentDraw(existing), alreadyRun: true };

    // Entries: one per qualifying paid order in the week, capped, minus anyone who may not take part.
    const orders = await prisma.businessOrder.findMany({
        where: { businessProfileId, customerId: { not: null }, status: { in: ['PAID', 'DELIVERED', 'COMPLETED'] }, createdAt: { gte: start, lt: end } },
        select: { customerId: true },
        take: 20000,
    });
    const perUser = {};
    for (const o of orders) perUser[o.customerId] = (perUser[o.customerId] || 0) + 1;
    // Apply the same minimum order rule as everywhere else.
    const counts = {};
    for (const userId of Object.keys(perUser)) {
        const qualifying = await qualifyingOrders(prisma, { businessProfileId, userId: Number(userId), from: start, to: end, limits });
        if (qualifying.length) counts[userId] = qualifying.length;
    }
    const raw = engine.drawEntriesFromCounts(counts, limits.drawEntryCapPerCustomer);

    const cooloffFrom = new Date(end.getTime() - limits.drawCooloffDays * DAY_MS);
    const monthFrom = new Date(end.getTime() - 30 * DAY_MS);
    const entries = [];
    for (const e of raw) {
        let excluded = await exclusionReason(prisma, { businessProfileId, userId: e.userId });
        if (!excluded && limits.drawCooloffDays > 0) {
            const recent = await prisma.storeRewardGrant.count({ where: { userId: e.userId, businessProfileId, source: 'DRAW', grantedAt: { gte: cooloffFrom } } });
            if (recent) excluded = 'COOL_OFF';
        }
        if (!excluded) {
            const month = await prisma.storeRewardGrant.count({ where: { userId: e.userId, source: 'DRAW', grantedAt: { gte: monthFrom } } });
            if (month >= limits.drawMonthlyWinCap) excluded = 'MONTHLY_CAP';
        }
        entries.push(excluded ? { ...e, excluded } : e);
    }
    const eligible = entries.filter((e) => !e.excluded);

    // The prize and the budget.
    const budgetPesewas = Math.min(engine.toPesewas(String(program.drawWeeklyBudgetCedi)) || 0, engine.toPesewas(limits.maxDrawWeeklyBudgetCedi) || 0);
    const prizes = await prisma.storeReward.findMany({ where: { programId: program.id, status: 'ACTIVE', drawPrize: true }, orderBy: { faceValueCedi: 'asc' } });
    const prize = prizes.find((p) => p.totalIssueCap === null || p.totalIssueCap === undefined || p.issuedCount < p.totalIssueCap) || null;
    const facePesewas = prize ? engine.toPesewas(String(prize.faceValueCedi)) : null;
    let skipReason = null;
    if (!eligible.length) skipReason = 'NO_ENTRIES';
    else if (!prize) skipReason = 'NO_PRIZE';
    else if (!facePesewas || budgetPesewas < facePesewas) skipReason = 'BUDGET_TOO_LOW';

    const drawSeed = seed || crypto.randomBytes(32).toString('hex');
    const seedCommitment = engine.sha256Hex(drawSeed);
    const drawId = crypto.randomUUID();
    let winnerIds = [];
    if (!skipReason) {
        const slots = Math.min(program.drawWinnersPerWeek, limits.maxDrawWinnersPerWeek, Math.floor(budgetPesewas / facePesewas), eligible.length);
        winnerIds = engine.pickWinners(eligible, slots, drawSeed);
    }

    try {
        const result = await prisma.$transaction(async (tx) => {
            const draw = await tx.storeRewardDraw.create({
                data: {
                    id: drawId, businessProfileId, weekKey: key, weekStart: start, weekEnd: end, status: skipReason ? 'SKIPPED' : 'DONE', skipReason,
                    algorithm: engine.DRAW_ALGORITHM, seed: drawSeed, seedCommitment, entries, winners: [],
                    budgetCedi: engine.fromPesewas(budgetPesewas), spentCedi: engine.fromPesewas(0), triggeredById: actorUserId, createdAt: now,
                },
            });
            const winners = [];
            let spent = 0;
            for (const userId of winnerIds) {
                const grant = await issueGrant(tx, { program, reward: prize, ruleId: null, userId, key: `draw:${drawId}:user:${userId}`, source: 'DRAW', drawId, now });
                if (!grant) break; // the prize's own issue cap ran out: the draw stops here
                winners.push({ userId, grantId: grant.id });
                spent += facePesewas;
            }
            const finished = await tx.storeRewardDraw.update({
                where: { id: draw.id }, data: { winners, spentCedi: engine.fromPesewas(spent), ...(winnerIds.length && !winners.length ? { status: 'SKIPPED', skipReason: 'PRIZE_CAP' } : {}) },
            });
            await tx.storeRewardEvent.create({
                data: {
                    businessProfileId, actorUserId, type: skipReason ? 'DRAW_SKIPPED' : 'DRAW_RUN', drawId, createdAt: now,
                    detail: { weekKey: key, skipReason, entries: entries.length, eligible: eligible.length, winners: winners.length, seedCommitment },
                },
            });
            return finished;
        });
        return { draw: presentDraw(result), alreadyRun: false };
    } catch (err) {
        if (isUniqueViolation(err)) {
            const again = await prisma.storeRewardDraw.findUnique({ where: { businessProfileId_weekKey: { businessProfileId, weekKey: key } } });
            if (again) return { draw: presentDraw(again), alreadyRun: true };
        }
        throw err;
    }
}

/** The audit view of a draw (admin): everything, including the seed and every entry. */
function presentDraw(d) {
    return {
        id: d.id, businessProfileId: d.businessProfileId, weekKey: d.weekKey, weekStart: d.weekStart, weekEnd: d.weekEnd,
        status: d.status, skipReason: d.skipReason || null, algorithm: d.algorithm, seed: d.seed, seedCommitment: d.seedCommitment,
        entries: d.entries, winners: d.winners, budgetCedi: engine.fromPesewas(engine.toPesewas(String(d.budgetCedi))),
        spentCedi: engine.fromPesewas(engine.toPesewas(String(d.spentCedi))), triggeredById: d.triggeredById ?? null, createdAt: d.createdAt,
        verification: engine.verifyDraw(d),
    };
}

/**
 * What a customer may see of the draw at a store: their OWN entries this
 * week, when it closes, and how the last draw went for them. Other people's
 * entries are never shown. A winner is named (by username) only if they opted in.
 */
async function getCustomerDrawStatus(prisma, { userId, businessProfileId, now = new Date() }) {
    const [limits, program, biz] = await Promise.all([
        getLimits(prisma),
        prisma.storeRewardProgram.findUnique({ where: { businessProfileId } }),
        prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, kybStatus: true } }),
    ]);
    if (!biz) throw new StoreRewardsError('BUSINESS_NOT_FOUND', 'Business not found.', 404);
    const none = { drawActive: false, weekKey: null, closesAt: null, myEntries: null, excluded: null, lastDraw: null };
    if (!program || !program.drawEnabled || programState(program, limits, biz.kybStatus, now) !== 'ACTIVE') return none;

    const tz = program.timezone;
    const weekKey = engine.weekKeyOf(now, tz);
    const { start, end } = engine.weekBounds(weekKey, tz);
    const excluded = await exclusionReason(prisma, { businessProfileId, userId });
    let myEntries = null;
    if (!excluded) {
        const mine = await qualifyingOrders(prisma, { businessProfileId, userId, from: start, to: end, limits });
        myEntries = Math.min(mine.length, limits.drawEntryCapPerCustomer);
    }
    const last = await prisma.storeRewardDraw.findFirst({ where: { businessProfileId }, orderBy: { weekEnd: 'desc' } });
    let lastDraw = null;
    if (last) {
        const winners = Array.isArray(last.winners) ? last.winners : [];
        const youWon = winners.some((w) => w.userId === userId);
        const named = [];
        for (const w of winners) {
            const pref = await prisma.storeRewardPreference.findUnique({ where: { userId: w.userId } });
            if (pref && pref.nameInDraw) {
                const u = await prisma.user.findUnique({ where: { id: w.userId }, select: { username: true } });
                if (u) named.push(u.username);
            }
        }
        lastDraw = { weekKey: last.weekKey, status: last.status, youWon, winnersDrawn: winners.length, namedWinners: named };
    }
    return { drawActive: true, weekKey, closesAt: end, myEntries, excluded, lastDraw };
}

/**
 * ADMIN AUDIT ONLY. Each winner gets their `username` (null if the account is
 * gone) so the audit page can name them. The stored draw and its verification
 * are untouched; this adds a field to the copy being returned. Never call this
 * for a customer or business response: a customer sees winners only through
 * getCustomerDrawStatus, which names a winner only if they opted in.
 */
async function withWinnerUsernames(prisma, presented) {
    const list = Array.isArray(presented) ? presented : [presented];
    const ids = [...new Set(list.flatMap((d) => (Array.isArray(d.winners) ? d.winners : []).map((w) => w.userId)).filter((id) => id !== null && id !== undefined))];
    const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true } }) : [];
    const nameOf = new Map(users.map((u) => [u.id, u.username]));
    const out = list.map((d) => ({ ...d, winners: (Array.isArray(d.winners) ? d.winners : []).map((w) => ({ ...w, username: nameOf.has(w.userId) ? nameOf.get(w.userId) : null })) }));
    return Array.isArray(presented) ? out : out[0];
}

async function listDraws(prisma, { businessProfileId = null, limit = 50 }) {
    const rows = await prisma.storeRewardDraw.findMany({ where: businessProfileId ? { businessProfileId } : {}, orderBy: { createdAt: 'desc' }, take: Math.min(limit, 200) });
    return rows.map(presentDraw);
}

module.exports = { runWeeklyDraw, presentDraw, getCustomerDrawStatus, listDraws, withWinnerUsernames };
