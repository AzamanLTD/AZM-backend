// services/businessSelection.js
// =============================================================================
// Which business is this person acting on?
//
// A person may own several businesses and may work at several (13 Dec 2026).
// Until now "the" business was the oldest one they own, else their oldest
// active employment. That default stays, so a person with one business sees
// no change. A client that works across businesses names the one it wants in
// the request header `x-azaman-business`.
//
// The header is a REQUEST, never an authority: it is honoured only when the
// server finds the caller's own durable relationship to that business (they
// own it, or they are an ACTIVE employee of it). Otherwise there is no
// context at all (fail closed), never a quiet fall back to another business,
// so a client holding a stale id cannot end up acting on a different business
// than it shows. Admin impersonation does not use this header (it has its own,
// validated, x-admin-business-id).
// =============================================================================
'use strict';

const { testingTag } = require('./testingBusiness');

const BUSINESS_HEADER = 'x-azaman-business';

// Same order everywhere: the oldest employment, then the id, so two active
// employments never resolve differently from one call to the next.
const employmentOrder = () => [{ hireDate: 'asc' }, { id: 'asc' }];

/** The business id the client asked for, or null. Trimmed, never trusted. */
function requestedBusinessIdOf(req) {
    let raw = req && req.headers ? req.headers[BUSINESS_HEADER] : null;
    if (Array.isArray(raw)) raw = raw[0];
    if (raw === undefined || raw === null) return null;
    const id = String(raw).trim();
    return id && id.length <= 64 ? id : null;
}

/**
 * The caller's ACTIVE employment, as prisma.businessEmployee.findFirst would
 * answer with `args` (select / include / omit). With `requestedBusinessId`
 * only that business's employment can answer.
 */
async function findActiveEmployment(prisma, userId, { requestedBusinessId = null, ...args } = {}) {
    if (userId === undefined || userId === null) return null;
    return prisma.businessEmployee.findFirst({
        ...args,
        where: {
            userId,
            status: 'ACTIVE',
            ...(requestedBusinessId ? { businessProfileId: requestedBusinessId } : {}),
        },
        orderBy: employmentOrder(),
    });
}

/** findActiveEmployment for the signed-in caller of a request (honours the header). */
function findCurrentEmployment(prisma, req, args = {}) {
    return findActiveEmployment(prisma, req.user && req.user.id, {
        ...args,
        requestedBusinessId: requestedBusinessIdOf(req),
    });
}

/**
 * The caller's relationship to exactly this business: owner, ACTIVE employee,
 * or nothing. Resolves { businessProfileId, isBusinessOwner, isEmployee } or null.
 */
async function resolveSelectedBusiness(prisma, userId, businessProfileId) {
    if (!businessProfileId || userId === undefined || userId === null) return null;
    const owned = await prisma.businessProfile.findFirst({
        where: { id: businessProfileId, userId },
        select: { id: true },
    });
    if (owned) return { businessProfileId: owned.id, isBusinessOwner: true, isEmployee: false };
    const employment = await findActiveEmployment(prisma, userId, {
        requestedBusinessId: businessProfileId,
        select: { businessProfileId: true },
    });
    if (employment) return { businessProfileId: employment.businessProfileId, isBusinessOwner: false, isEmployee: true };
    return null;
}

// The picker exposes public workplace labels only. Shift state stays on
// my-dashboard and is resolved again for the selected employment.
async function listWorkplaces(prisma, userId) {
    const jobs = await prisma.businessEmployee.findMany({
        where: { userId, status: 'ACTIVE' },
        orderBy: employmentOrder(),
        select: {
            role: true, title: true,
            businessProfile: { select: { id: true, businessName: true, isTesting: true, category: true } },
        },
    });
    const verticals = { FOOD_BEVERAGE: 'Eat', RETAIL: 'Shop', HOSPITALITY: 'Stay',
        LOGISTICS: 'Ride', FUEL: 'Fuel' };
    return jobs.map(({ role, title, businessProfile: profile }) => ({
        id: profile.id, businessName: profile.businessName, ...testingTag(profile),
        vertical: verticals[profile.category] ?? '\u2014',
        highestRole: role === 'MANAGER',
        roleLabel: title?.trim() || role.charAt(0) + role.slice(1).toLowerCase(),
    }));
}

/** Where this person worked before: their payslips there can still be read. */
async function listPastWorkplaces(prisma, userId) {
    const jobs = await prisma.businessEmployee.findMany({
        where: { userId, status: 'TERMINATED' },
        orderBy: { terminationDate: 'desc' },
        select: { terminationDate: true, businessProfile: { select: { id: true, businessName: true } } },
    });
    return jobs.map(({ terminationDate, businessProfile }) => ({ ...businessProfile, leftOn: terminationDate }));
}

module.exports = {
    listWorkplaces,
    listPastWorkplaces,
    BUSINESS_HEADER,
    employmentOrder,
    requestedBusinessIdOf,
    findActiveEmployment,
    findCurrentEmployment,
    resolveSelectedBusiness,
};
