// services/storeRewards/programService.js
// =============================================================================
// A business's rewards program: the on/off switch, the earning rules and the
// reward catalogue. Everything is checked against the platform limits
// (limits.js) before it is written, and every change bumps the program
// version and writes an audit event, so a voucher can be traced to the rules
// that were live when it was issued.
// =============================================================================
'use strict';

const { StoreRewardsError, getLimits } = require('./limits');
const { toPesewas, fromPesewas, isValidTimezone } = require('./engine');

const REWARD_TYPES = Object.freeze(['DISCOUNT_PERCENT', 'DISCOUNT_FIXED', 'FREE_ITEM', 'BUNDLE']);
const RULE_KINDS = Object.freeze(['ORDER_COUNT', 'SPEND_CEDI', 'ORDER_STREAK']);
const STREAK_UNITS = Object.freeze(['DAY', 'WEEK']);

const bad = (code, message, detail) => new StoreRewardsError(code, message, 400, detail || null);
const text = (v) => (v === undefined || v === null ? null : String(v).trim());
const cediText = (v) => { const p = toPesewas(v === undefined || v === null ? null : String(v)); return p === null ? null : fromPesewas(p); };

function presentProgram(p) {
    if (!p) return null;
    return {
        id: p.id, businessProfileId: p.businessProfileId, enabled: p.enabled, timezone: p.timezone,
        startsAt: p.startsAt || null, endsAt: p.endsAt || null, termsText: p.termsText || null, version: p.version,
        drawEnabled: p.drawEnabled, drawWeeklyBudgetCedi: cediText(p.drawWeeklyBudgetCedi), drawWinnersPerWeek: p.drawWinnersPerWeek,
        createdAt: p.createdAt, updatedAt: p.updatedAt,
    };
}

function presentReward(r) {
    return {
        id: r.id, type: r.type, title: r.title, description: r.description || null,
        percentOff: r.percentOff === null || r.percentOff === undefined ? null : cediText(r.percentOff),
        amountOffCedi: cediText(r.amountOffCedi), minSpendCedi: cediText(r.minSpendCedi),
        productId: r.productId || null, itemName: r.itemName || null, bundleItems: r.bundleItems || null,
        bundlePriceCedi: cediText(r.bundlePriceCedi), faceValueCedi: cediText(r.faceValueCedi),
        validDays: r.validDays, totalIssueCap: r.totalIssueCap ?? null, perCustomerCap: r.perCustomerCap ?? null,
        issuedCount: r.issuedCount, drawPrize: r.drawPrize, status: r.status,
    };
}

function presentRule(r) {
    return {
        id: r.id, kind: r.kind, threshold: r.kind === 'SPEND_CEDI' ? null : r.threshold, thresholdCedi: cediText(r.thresholdCedi),
        streakUnit: r.kind === 'ORDER_STREAK' ? r.streakUnit : null, graceUnits: r.kind === 'ORDER_STREAK' ? r.graceUnits : null,
        rewardId: r.rewardId, repeatable: r.repeatable, cooldownDays: r.cooldownDays, countFrom: r.countFrom, status: r.status,
    };
}

async function loadProgram(prisma, businessProfileId) {
    return prisma.storeRewardProgram.findUnique({ where: { businessProfileId } });
}

async function requireProgram(prisma, businessProfileId) {
    const program = await loadProgram(prisma, businessProfileId);
    if (!program) throw new StoreRewardsError('PROGRAM_NOT_FOUND', 'This business has no rewards program yet.', 404);
    return program;
}

async function recordChange(tx, program, actorUserId, what, detail) {
    await tx.storeRewardProgram.update({ where: { id: program.id }, data: { version: { increment: 1 } } });
    await tx.storeRewardEvent.create({
        data: { businessProfileId: program.businessProfileId, actorUserId, type: 'PROGRAM_CHANGED', detail: { what, programVersion: program.version + 1, ...detail } },
    });
}

/** The whole program for the business portal: settings, rules, rewards, the limits that bound them. */
async function getProgramView(prisma, businessProfileId) {
    const limits = await getLimits(prisma);
    const program = await loadProgram(prisma, businessProfileId);
    if (!program) return { program: null, rules: [], rewards: [], limits };
    const [rules, rewards] = await Promise.all([
        prisma.storeRewardRule.findMany({ where: { programId: program.id }, orderBy: { createdAt: 'asc' } }),
        prisma.storeReward.findMany({ where: { programId: program.id }, orderBy: { createdAt: 'asc' } }),
    ]);
    return { program: presentProgram(program), rules: rules.map(presentRule), rewards: rewards.map(presentReward), limits };
}

function validateTimezone(tz) {
    if (tz === undefined) return undefined;
    if (!isValidTimezone(tz)) throw bad('INVALID_TIMEZONE', 'Unknown timezone.');
    return tz;
}

function parseDate(v, field) {
    if (v === undefined) return undefined;
    if (v === null) return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw bad('INVALID_DATE', `${field} is not a date.`);
    return d;
}

/** Create the program on first save, then edit it. Turning it ON is checked. */
async function saveProgram(prisma, { businessProfileId, actorUserId, body }) {
    const limits = await getLimits(prisma);
    const b = body || {};
    const data = {};
    if (b.timezone !== undefined) data.timezone = validateTimezone(b.timezone);
    if (b.startsAt !== undefined) data.startsAt = parseDate(b.startsAt, 'startsAt');
    if (b.endsAt !== undefined) data.endsAt = parseDate(b.endsAt, 'endsAt');
    if (data.startsAt && data.endsAt && data.endsAt <= data.startsAt) throw bad('INVALID_DATE', 'endsAt must be after startsAt.');
    if (b.termsText !== undefined) {
        const t = text(b.termsText);
        if (t && t.length > 1000) throw bad('INVALID_TEXT', 'termsText is longer than 1000 characters.');
        data.termsText = t || null;
    }
    if (b.drawEnabled !== undefined) {
        if (typeof b.drawEnabled !== 'boolean') throw bad('INVALID_VALUE', 'drawEnabled must be true or false.');
        data.drawEnabled = b.drawEnabled;
    }
    if (b.drawWeeklyBudgetCedi !== undefined) {
        const p = toPesewas(String(b.drawWeeklyBudgetCedi));
        if (p === null) throw bad('INVALID_VALUE', 'drawWeeklyBudgetCedi must be an exact decimal string.');
        if (p > toPesewas(limits.maxDrawWeeklyBudgetCedi)) {
            throw bad('LIMIT_EXCEEDED', `The weekly draw budget cannot exceed GHS ${limits.maxDrawWeeklyBudgetCedi}.`, { limit: 'maxDrawWeeklyBudgetCedi', max: limits.maxDrawWeeklyBudgetCedi });
        }
        data.drawWeeklyBudgetCedi = fromPesewas(p);
    }
    if (b.drawWinnersPerWeek !== undefined) {
        if (!Number.isInteger(b.drawWinnersPerWeek) || b.drawWinnersPerWeek < 1) throw bad('INVALID_VALUE', 'drawWinnersPerWeek must be a whole number of 1 or more.');
        if (b.drawWinnersPerWeek > limits.maxDrawWinnersPerWeek) {
            throw bad('LIMIT_EXCEEDED', `A draw may have at most ${limits.maxDrawWinnersPerWeek} winners a week.`, { limit: 'maxDrawWinnersPerWeek', max: limits.maxDrawWinnersPerWeek });
        }
        data.drawWinnersPerWeek = b.drawWinnersPerWeek;
    }
    if (b.enabled !== undefined) {
        if (typeof b.enabled !== 'boolean') throw bad('INVALID_VALUE', 'enabled must be true or false.');
        data.enabled = b.enabled;
    }

    const existing = await loadProgram(prisma, businessProfileId);
    // The first save always creates the program OFF, so there is nothing to check yet.
    const turningOn = Boolean(existing) && data.enabled === true && !existing.enabled;
    const drawingOn = Boolean(existing) && data.drawEnabled === true && !existing.drawEnabled;
    if (turningOn) {
        if (limits.killSwitch) throw new StoreRewardsError('REWARDS_DISABLED', 'Store rewards are switched off by Azaman for now.', 403);
        if (limits.requireKybVerified) {
            const biz = await prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { kybStatus: true } });
            if (!biz || biz.kybStatus !== 'VERIFIED') {
                throw new StoreRewardsError('KYB_REQUIRED', 'The business must be verified before it can switch rewards on.', 403);
            }
        }
        const [rules, rewards] = await Promise.all([
            prisma.storeRewardRule.count({ where: { programId: existing.id, status: 'ACTIVE' } }),
            prisma.storeReward.count({ where: { programId: existing.id, status: 'ACTIVE' } }),
        ]);
        if (!rules || !rewards) throw bad('PROGRAM_INCOMPLETE', 'Add at least one rule and one reward before switching the program on.');
    }
    if (drawingOn) {
        const prizes = await prisma.storeReward.count({ where: { programId: existing.id, status: 'ACTIVE', drawPrize: true } });
        if (!prizes) throw bad('PROGRAM_INCOMPLETE', 'Mark at least one reward as a draw prize before switching the draw on.');
    }

    if (!existing) {
        // First save creates the program OFF, whatever was asked: it is switched on
        // by a second save once a rule and a reward exist.
        const { enabled, drawEnabled, ...rest } = data;
        const created = await prisma.storeRewardProgram.create({ data: { businessProfileId, ...rest } });
        await prisma.storeRewardEvent.create({ data: { businessProfileId, actorUserId, type: 'PROGRAM_CHANGED', detail: { what: 'created', programVersion: 1 } } });
        return presentProgram(created);
    }
    return prisma.$transaction(async (tx) => {
        const updated = await tx.storeRewardProgram.update({ where: { id: existing.id }, data });
        await recordChange(tx, existing, actorUserId, 'settings', { changed: Object.keys(data) });
        return presentProgram({ ...updated, version: existing.version + 1 });
    });
}

// ── Rewards ─────────────────────────────────────────────────────────────────
async function validateReward(prisma, program, body, limits, { partialOf } = {}) {
    const b = { ...(partialOf ? presentReward(partialOf) : {}), ...(body || {}) };
    if (!REWARD_TYPES.includes(b.type)) throw bad('INVALID_TYPE', `type must be one of ${REWARD_TYPES.join(', ')}.`);
    const title = text(b.title);
    if (!title || title.length > 120) throw bad('INVALID_TEXT', 'A title of 1 to 120 characters is required.');
    const description = text(b.description);
    if (description && description.length > 300) throw bad('INVALID_TEXT', 'description is longer than 300 characters.');

    const data = { type: b.type, title, description: description || null, percentOff: null, amountOffCedi: null, minSpendCedi: null,
        productId: null, itemName: null, bundleItems: null, bundlePriceCedi: null };
    const maxValue = toPesewas(limits.maxRewardValueCedi);
    const cedi = (field, { required = false } = {}) => {
        const raw = b[field];
        if (raw === undefined || raw === null || raw === '') {
            if (required) throw bad('INVALID_VALUE', `${field} is required.`);
            return null;
        }
        const p = typeof raw === 'string' ? toPesewas(raw) : null;
        if (p === null || p <= 0) throw bad('INVALID_VALUE', `${field} must be an exact decimal string above zero, such as "20.00".`);
        return p;
    };

    let faceValue = null;
    if (b.type === 'DISCOUNT_PERCENT') {
        const raw = b.percentOff === undefined || b.percentOff === null ? null : String(b.percentOff);
        const pct = raw === null ? null : toPesewas(raw); // two decimals, as a hundredth of a percent
        if (pct === null || pct <= 0) throw bad('INVALID_VALUE', 'percentOff is required, as a decimal above zero.');
        if (pct > toPesewas(limits.maxPercentOff)) {
            throw bad('LIMIT_EXCEEDED', `A discount cannot be more than ${limits.maxPercentOff} percent.`, { limit: 'maxPercentOff', max: limits.maxPercentOff });
        }
        data.percentOff = fromPesewas(pct);
        data.minSpendCedi = fromPesewas(cedi('minSpendCedi'));
        faceValue = cedi('faceValueCedi', { required: true }); // the most it can cost the business
    } else if (b.type === 'DISCOUNT_FIXED') {
        const off = cedi('amountOffCedi', { required: true });
        data.amountOffCedi = fromPesewas(off);
        data.minSpendCedi = fromPesewas(cedi('minSpendCedi'));
        faceValue = cedi('faceValueCedi') ?? off;
    } else if (b.type === 'FREE_ITEM') {
        const itemName = text(b.itemName);
        const productId = text(b.productId);
        if (!itemName && !productId) throw bad('INVALID_VALUE', 'Name the free item (itemName) or link a product (productId).');
        if (productId) {
            const product = await prisma.businessProduct.findFirst({ where: { id: productId, businessProfileId: program.businessProfileId }, select: { id: true, name: true } });
            if (!product) throw bad('PRODUCT_NOT_FOUND', 'That product is not on this business.');
            data.productId = product.id;
            data.itemName = itemName || product.name || null;
        } else {
            data.itemName = itemName;
        }
        faceValue = cedi('faceValueCedi', { required: true });
    } else {
        const items = b.bundleItems;
        if (!Array.isArray(items) || !items.length || items.length > 10) throw bad('INVALID_VALUE', 'bundleItems must list 1 to 10 items.');
        data.bundleItems = items.map((i) => {
            const name = text(i && i.name);
            const qty = i && Number.isInteger(i.qty) ? i.qty : 1;
            if (!name || name.length > 80 || qty < 1 || qty > 20) throw bad('INVALID_VALUE', 'Each bundle item needs a name (up to 80 characters) and a quantity of 1 to 20.');
            return { name, qty };
        });
        const price = cedi('bundlePriceCedi');
        const off = cedi('amountOffCedi');
        if (price === null && off === null) throw bad('INVALID_VALUE', 'Give the bundle a fixed price (bundlePriceCedi) or an amount off (amountOffCedi).');
        data.bundlePriceCedi = fromPesewas(price);
        data.amountOffCedi = fromPesewas(off);
        faceValue = cedi('faceValueCedi', { required: true });
    }
    if (faceValue > maxValue) {
        throw bad('LIMIT_EXCEEDED', `A reward cannot be worth more than GHS ${limits.maxRewardValueCedi}.`, { limit: 'maxRewardValueCedi', max: limits.maxRewardValueCedi });
    }
    data.faceValueCedi = fromPesewas(faceValue);

    if (!Number.isInteger(b.validDays) || b.validDays < limits.minValidDays || b.validDays > limits.maxValidDays) {
        throw bad('LIMIT_EXCEEDED', `A reward must stay valid for ${limits.minValidDays} to ${limits.maxValidDays} days.`, { limit: 'maxValidDays', min: limits.minValidDays, max: limits.maxValidDays });
    }
    data.validDays = b.validDays;
    for (const f of ['totalIssueCap', 'perCustomerCap']) {
        if (b[f] === undefined || b[f] === null) { data[f] = null; continue; }
        if (!Number.isInteger(b[f]) || b[f] < 1) throw bad('INVALID_VALUE', `${f} must be a whole number of 1 or more, or left empty.`);
        data[f] = b[f];
    }
    data.drawPrize = b.drawPrize === true;
    return data;
}

async function createReward(prisma, { businessProfileId, actorUserId, body }) {
    const program = await requireProgram(prisma, businessProfileId);
    const limits = await getLimits(prisma);
    const count = await prisma.storeReward.count({ where: { programId: program.id, status: 'ACTIVE' } });
    if (count >= limits.maxRewardsPerProgram) {
        throw bad('LIMIT_EXCEEDED', `A program may have at most ${limits.maxRewardsPerProgram} active rewards.`, { limit: 'maxRewardsPerProgram', max: limits.maxRewardsPerProgram });
    }
    const data = await validateReward(prisma, program, body, limits);
    return prisma.$transaction(async (tx) => {
        const row = await tx.storeReward.create({ data: { programId: program.id, ...data } });
        await recordChange(tx, program, actorUserId, 'reward.created', { rewardId: row.id });
        return presentReward(row);
    });
}

async function updateReward(prisma, { businessProfileId, actorUserId, rewardId, body }) {
    const program = await requireProgram(prisma, businessProfileId);
    const current = await prisma.storeReward.findFirst({ where: { id: rewardId, programId: program.id } });
    if (!current) throw new StoreRewardsError('REWARD_NOT_FOUND', 'Reward not found.', 404);
    const limits = await getLimits(prisma);
    const data = await validateReward(prisma, program, body, limits, { partialOf: current });
    return prisma.$transaction(async (tx) => {
        const row = await tx.storeReward.update({ where: { id: current.id }, data });
        await recordChange(tx, program, actorUserId, 'reward.updated', { rewardId: row.id });
        return presentReward(row);
    });
}

/** Archive, never delete: vouchers already issued keep their terms. Rules that grant it are archived too. */
async function archiveReward(prisma, { businessProfileId, actorUserId, rewardId }) {
    const program = await requireProgram(prisma, businessProfileId);
    const current = await prisma.storeReward.findFirst({ where: { id: rewardId, programId: program.id } });
    if (!current) throw new StoreRewardsError('REWARD_NOT_FOUND', 'Reward not found.', 404);
    return prisma.$transaction(async (tx) => {
        const row = await tx.storeReward.update({ where: { id: current.id }, data: { status: 'ARCHIVED', drawPrize: false } });
        await tx.storeRewardRule.updateMany({ where: { programId: program.id, rewardId: current.id, status: 'ACTIVE' }, data: { status: 'ARCHIVED' } });
        await recordChange(tx, program, actorUserId, 'reward.archived', { rewardId: current.id });
        return presentReward(row);
    });
}

// ── Rules ───────────────────────────────────────────────────────────────────
async function validateRule(prisma, program, body, limits, { partialOf } = {}) {
    const b = { ...(partialOf ? presentRule(partialOf) : {}), ...(body || {}) };
    if (!RULE_KINDS.includes(b.kind)) throw bad('INVALID_TYPE', `kind must be one of ${RULE_KINDS.join(', ')}.`);
    const data = { kind: b.kind, threshold: 0, thresholdCedi: null, streakUnit: 'WEEK', graceUnits: 0, repeatable: b.repeatable === true, cooldownDays: 0 };
    if (b.kind === 'SPEND_CEDI') {
        const p = typeof b.thresholdCedi === 'string' ? toPesewas(b.thresholdCedi) : null;
        if (p === null || p <= 0) throw bad('INVALID_VALUE', 'thresholdCedi must be an exact decimal string above zero.');
        if (p < toPesewas(limits.minOrderCedi) * limits.minThreshold) {
            throw bad('LIMIT_EXCEEDED', 'The spend target is too low.', { limit: 'minThreshold' });
        }
        data.thresholdCedi = fromPesewas(p);
    } else {
        if (!Number.isInteger(b.threshold) || b.threshold < limits.minThreshold || b.threshold > limits.maxThreshold) {
            throw bad('LIMIT_EXCEEDED', `The target must be from ${limits.minThreshold} to ${limits.maxThreshold}.`, { limit: 'minThreshold', min: limits.minThreshold, max: limits.maxThreshold });
        }
        data.threshold = b.threshold;
    }
    if (b.kind === 'ORDER_STREAK') {
        const unit = b.streakUnit === null || b.streakUnit === undefined ? 'WEEK' : b.streakUnit;
        if (!STREAK_UNITS.includes(unit)) throw bad('INVALID_VALUE', 'streakUnit must be DAY or WEEK.');
        data.streakUnit = unit;
        const grace = b.graceUnits === null || b.graceUnits === undefined ? 0 : b.graceUnits;
        if (!Number.isInteger(grace) || grace < 0 || grace > limits.maxGraceUnits) {
            throw bad('LIMIT_EXCEEDED', `A streak may forgive at most ${limits.maxGraceUnits} missed ${unit === 'DAY' ? 'days' : 'weeks'}.`, { limit: 'maxGraceUnits', max: limits.maxGraceUnits });
        }
        data.graceUnits = grace;
    }
    const cooldown = b.cooldownDays === null || b.cooldownDays === undefined ? 0 : b.cooldownDays;
    if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 365) throw bad('INVALID_VALUE', 'cooldownDays must be a whole number from 0 to 365.');
    data.cooldownDays = cooldown;
    const reward = typeof b.rewardId === 'string' ? await prisma.storeReward.findFirst({ where: { id: b.rewardId, programId: program.id, status: 'ACTIVE' } }) : null;
    if (!reward) throw bad('REWARD_NOT_FOUND', 'rewardId must be an active reward of this program.');
    data.rewardId = reward.id;
    return data;
}

async function createRule(prisma, { businessProfileId, actorUserId, body, now = new Date() }) {
    const program = await requireProgram(prisma, businessProfileId);
    const limits = await getLimits(prisma);
    const count = await prisma.storeRewardRule.count({ where: { programId: program.id, status: 'ACTIVE' } });
    if (count >= limits.maxRulesPerProgram) {
        throw bad('LIMIT_EXCEEDED', `A program may have at most ${limits.maxRulesPerProgram} active rules.`, { limit: 'maxRulesPerProgram', max: limits.maxRulesPerProgram });
    }
    const data = await validateRule(prisma, program, body, limits);
    return prisma.$transaction(async (tx) => {
        // Orders count from this moment: switching a rule on never pays for history.
        const row = await tx.storeRewardRule.create({ data: { programId: program.id, ...data, countFrom: now } });
        await recordChange(tx, program, actorUserId, 'rule.created', { ruleId: row.id });
        return presentRule(row);
    });
}

async function updateRule(prisma, { businessProfileId, actorUserId, ruleId, body }) {
    const program = await requireProgram(prisma, businessProfileId);
    const current = await prisma.storeRewardRule.findFirst({ where: { id: ruleId, programId: program.id } });
    if (!current) throw new StoreRewardsError('RULE_NOT_FOUND', 'Rule not found.', 404);
    const limits = await getLimits(prisma);
    const data = await validateRule(prisma, program, { ...body, kind: current.kind }, limits, { partialOf: current });
    return prisma.$transaction(async (tx) => {
        const row = await tx.storeRewardRule.update({ where: { id: current.id }, data });
        await recordChange(tx, program, actorUserId, 'rule.updated', { ruleId: row.id });
        return presentRule(row);
    });
}

async function archiveRule(prisma, { businessProfileId, actorUserId, ruleId }) {
    const program = await requireProgram(prisma, businessProfileId);
    const current = await prisma.storeRewardRule.findFirst({ where: { id: ruleId, programId: program.id } });
    if (!current) throw new StoreRewardsError('RULE_NOT_FOUND', 'Rule not found.', 404);
    return prisma.$transaction(async (tx) => {
        const row = await tx.storeRewardRule.update({ where: { id: current.id }, data: { status: 'ARCHIVED' } });
        await recordChange(tx, program, actorUserId, 'rule.archived', { ruleId: current.id });
        return presentRule(row);
    });
}

module.exports = {
    REWARD_TYPES, RULE_KINDS, presentProgram, presentReward, presentRule,
    loadProgram, requireProgram, getProgramView, saveProgram,
    createReward, updateReward, archiveReward, createRule, updateRule, archiveRule,
};
