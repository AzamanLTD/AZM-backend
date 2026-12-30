'use strict';

const { employeeRights } = require('./access/effectiveRights');
const { scopeOf } = require('./access/outletScope');
const { RIGHT } = require('./access/fuelBoardAccess');
const { tellPerson } = require('./tellBusiness');

const account = { select: { id: true, isDeleted: true, banStatus: true } };
const validId = id => Number.isSafeInteger(id) && id > 0;
const active = user => validId(user?.id) && user.isDeleted === false && user.banStatus === 'ACTIVE';

// Resolve the exact station before saving a request. Use the same effective
// outlet grants as the Fuel board, including grants held only at one outlet.
async function recipients(prisma, { businessProfileId, locationId }) {
    if (![businessProfileId, locationId].every(id => typeof id === 'string' && id.trim())) return [];
    const business = await prisma.businessProfile.findFirst({
        where: {
            id: businessProfileId, category: 'FUEL', isSuspended: false,
            locations: { some: { id: locationId, isActive: true } },
        },
        select: {
            user: account,
            employees: {
                where: { status: 'ACTIVE' },
                select: {
                    user: account, businessProfileId: true, role: true, permissions: true,
                    roleAssignments: { select: {
                        businessProfileId: true, locationId: true, grants: true, revokes: true,
                        startsAt: true, expiresAt: true,
                        role: { select: { permissions: true, archivedAt: true, businessProfileId: true } },
                    } },
                },
            },
        },
    });
    if (!business) return [];
    const ids = new Set();
    if (active(business.user)) ids.add(business.user.id);
    const now = new Date();
    for (const employee of business.employees) {
        if (employee.businessProfileId !== businessProfileId || !active(employee.user)) continue;
        if (scopeOf(employeeRights(employee, now, { strictAssignments: true })).can(RIGHT, locationId)) ids.add(employee.user.id);
    }
    return [...ids];
}

// Send only after commit. Both the lock screen and the inbox get the same
// generic text and destination. The signed-in screen rechecks access.
async function send(app, userId, notice) {
    if (!validId(userId) || !app) return false;
    try {
        return await tellPerson(app, { userId, ...notice });
    } catch {
        return false;
    }
}

async function notifyStaff(app, ids, businessId) {
    let sent = 0;
    for (const userId of new Set(ids)) {
        const accepted = await send(app, userId, {
            title: 'New fuel request',
            body: 'Open the station queue to review the request.',
            payload: { route: '/worker', action: 'OPEN_WORK', side: 'BUSINESS', opens: 'FUEL_REQUESTS', businessId },
        });
        if (accepted) sent++;
    }
    return sent;
}

function notifyCustomer(app, userId) {
    return send(app, userId, {
        title: 'Fuel request update',
        body: 'Open Fuel to check your request.',
        payload: { route: '/business-market', action: 'OPEN_MARKETPLACE', category: 'FUEL' },
    });
}

module.exports = { recipients, notifyStaff, notifyCustomer };
