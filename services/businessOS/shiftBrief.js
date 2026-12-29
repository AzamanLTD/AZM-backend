const { findActiveEmployment } = require('../businessSelection');
const { resolvePermissions } = require('../../middleware/requirePermission');
const { OPEN_SHIFT } = require('./shiftService');

// Only personal assignments. Never count the whole outlet's queue here.
// The labels also tell the worker what this check actually covered.
async function duties(db, employee, permissions) {
    const { businessProfileId, userId, id: employeeId } = employee;
    const can = key => permissions.includes('*') || permissions.includes(key);
    switch (employee.businessProfile.category) {
        case 'FOOD_BEVERAGE': {
            // A cook can also wait tables. Keep the two queues independent,
            // including when one is empty. These checks never transfer a job.
            const checks = [];
            if (can('restaurant.floor.serve') || can('restaurant.dinein.manage')) {
                checks.push(db.dineInTab.count({ where: {
                    businessProfileId, waiterUserId: userId, status: { in: ['OPEN', 'FINALIZED'] },
                } }).then(count => ['Open tabs', count]));
            }
            // Match the board's read gate. Pending approval and held courses
            // are not yet work the cook can start. Ready dishes await handoff.
            if (can('restaurant.kitchen.view') || can('restaurant.dinein.manage')) {
                checks.push(db.kitchenOrder.count({ where: {
                    businessProfileId, employeeId,
                    status: { in: ['NEW', 'PREPARING', 'READY'] },
                    NOT: { businessOrder: { is: { status: { in: ['CANCELLED', 'REFUNDED'] } } } },
                } }).then(count => ['Kitchen tickets', count]));
            }
            return Promise.all(checks);
        }
        case 'RETAIL':
            if (can('retail.view')) {
                return [['Stock counts', await db.stockCount.count({ where: {
                    businessProfileId, createdById: userId, status: { in: ['OPEN', 'COUNTED'] },
                } })]];
            }
            break;
        case 'HOSPITALITY':
            if (can('hotel.housekeeping.manage')) {
                return [['Room tasks', await db.hotelHousekeepingTask.count({ where: {
                    businessProfileId, employeeId, status: { in: ['PENDING', 'IN_PROGRESS', 'FAILED'] },
                } })]];
            }
            break;
        case 'LOGISTICS':
            if (can('transit.trips.view')) {
                return [['Active trips', await db.driverAssignment.count({ where: {
                    businessProfileId, employeeId, userId, status: { in: ['CHECKED_IN', 'ON_DUTY'] },
                    // A trip can finish before the driver signs off.
                    trip: { is: { businessProfileId, status: { notIn: ['CANCELLED', 'ARRIVED', 'COMPLETED'] } } },
                } })]];
            }
            break;
    }
    // Fuel has no personal pump ledger in the launch edition.
    return [];
}

function refuse(statusCode, message) {
    throw Object.assign(new Error(message), { statusCode });
}

async function shiftBrief(db, { userId, businessProfileId, shiftId }, now = new Date()) {
    if (!userId) refuse(401, 'Sign in first.');
    if (!businessProfileId || typeof shiftId !== 'string' || !shiftId.trim() || shiftId.length > 64) {
        refuse(400, 'Choose a workplace and an active shift.');
    }
    const employee = await findActiveEmployment(db, userId, {
        requestedBusinessId: businessProfileId,
        select: { id: true, businessProfileId: true, userId: true, businessProfile: { select: { category: true } } },
    });
    if (!employee) refuse(403, 'You are not on staff here.');
    const scope = { businessProfileId, employeeId: employee.id, userId };
    const shift = await db.shift.findFirst({
        where: { ...scope, id: shiftId, ...OPEN_SHIFT }, select: { id: true },
    });
    if (!shift) refuse(404, 'This shift is not open here.');

    // Ghana's calendar day is UTC. An overnight shift stays visible after midnight.
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    const tomorrow = new Date(start.getTime() + 86400000);
    const [upcoming, cover, assignments] = await Promise.all([
        db.shift.count({ where: { ...scope, status: 'SCHEDULED', startTime: { gt: now, lt: tomorrow } } }),
        db.shiftSwap.count({ where: {
            businessProfileId, requestingEmployeeId: employee.id, requestingUserId: userId,
            status: 'PENDING', requestingShift: { businessProfileId, status: 'SCHEDULED', startTime: { gt: now } },
        } }),
        resolvePermissions(db, userId, businessProfileId).then(rights => duties(db, employee, rights)),
    ]);
    const checks = [['Pending cover requests', cover], ...assignments];
    return {
        businessProfileId, shiftId,
        metrics: [['Later today', upcoming], ['Cover requests', cover], ...assignments]
            .map(([label, value]) => ({ label, value })),
        checked: checks.map(([label]) => label),
        items: checks.filter(([, count]) => count > 0).map(([label, count]) => ({ text: label + ': ' + count })),
    };
}

module.exports = { shiftBrief };
