const { findActiveEmployment } = require('../businessSelection');
const { resolvePermissions } = require('../../middleware/requirePermission');
const { employeeRights } = require('../access/effectiveRights');
const { scopeOf, resolveOutletScope } = require('../access/outletScope');
const { OPEN_SHIFT } = require('./shiftService');

async function stockDuties(db, businessProfileId, userId, locationId) {
    const where = { businessProfileId, status: { in: ['OPEN', 'COUNTED'] } };
    // During rollout an older Prisma client only knows about the creator.
    if (!locationId && !db.dutyHandover?.findMany) {
        return db.stockCount.count({ where: { ...where, createdById: userId } });
    }
    let open = await db.stockCount.findMany({
        where, select: { id: true, createdById: true,
            ...(locationId ? { items: { select: { productId: true } } } : {}) },
    });
    if (locationId && open.length) {
        // Count only complete, single-outlet sets, just as the handover
        // service does. An unassigned, missing or mixed shelf is unresolved.
        const ids = [...new Set(open.flatMap(c => c.items.map(i => i.productId)))];
        if (!ids.length) return 0;
        const products = await db.businessProduct.findMany({
            where: { businessProfileId, locationId, id: { in: ids } }, select: { id: true },
        });
        const local = new Set(products.map(p => p.id));
        open = open.filter(c => c.items.length && c.items.every(i => local.has(i.productId)));
    }
    if (!db.dutyHandover?.findMany) return open.filter(c => c.createdById === userId).length;
    if (!open.length) return 0;
    // Resolve the latest acceptance across all recipients before filtering
    // by worker. A second transfer must remove the first recipient's duty.
    let accepted;
    try {
        accepted = await db.dutyHandover.findMany({
            where: {
                businessProfileId, kind: 'STOCK', status: 'ACCEPTED',
                jobId: { in: open.map(count => count.id) },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            distinct: ['jobId'],
            select: { jobId: true, toUserId: true },
        });
    } catch (error) {
        // Only a missing handover table means the migration is still pending.
        if (error.code !== 'P2021') throw error;
        accepted = [];
    }
    const assigned = new Map(accepted.map(row => [row.jobId, row.toUserId]));
    return open.filter(count => (assigned.get(count.id) ?? count.createdById) === userId).length;
}

// Only personal assignments. Never count the whole outlet's queue here.
// The labels also tell the worker what this check actually covered.
async function duties(db, employee, shift, now) {
    const { businessProfileId, userId, id: employeeId } = employee;
    if (employee.businessProfile.category === 'FUEL') return [];
    const { locationId } = shift;
    const outlet = locationId ? { locationId } : {};
    // Assignments supersede legacy grants. Never use a stale wildcard after
    // expiry or infer another branch's rights for an unscoped clock-in.
    const access = employee.roleAssignments?.length
        ? scopeOf(employeeRights(employee, now, { strictAssignments: true })) : null;
    const permissions = access ? [] : await resolvePermissions(db, userId, businessProfileId);
    const can = key => access ? access.can(key, locationId) : permissions.includes('*') || permissions.includes(key);
    switch (employee.businessProfile.category) {
        case 'FOOD_BEVERAGE': {
            // A cook can also wait tables. Keep the two queues independent,
            // including when one is empty. These checks never transfer a job.
            const checks = [];
            if (can('restaurant.floor.serve') || can('restaurant.dinein.manage')) {
                checks.push(db.dineInTab.count({ where: {
                    businessProfileId, ...outlet, waiterUserId: userId, status: { in: ['OPEN', 'FINALIZED'] },
                } }).then(count => ['Open tabs', count]));
            }
            // Match the board's read gate. Pending approval and held courses
            // are not yet work the cook can start. Ready dishes await handoff.
            if (can('restaurant.kitchen.view') || can('restaurant.dinein.manage')) {
                checks.push(db.kitchenOrder.count({ where: {
                    businessProfileId, employeeId, ...outlet,
                    status: { in: ['NEW', 'PREPARING', 'READY'] },
                    NOT: { businessOrder: { is: { status: { in: ['CANCELLED', 'REFUNDED'] } } } },
                } }).then(count => ['Kitchen tickets', count]));
            }
            return Promise.all(checks);
        }
        case 'RETAIL':
            if (can('retail.view')) {
                return [['Stock counts', await stockDuties(db, businessProfileId, userId, locationId)]];
            }
            break;
        case 'HOSPITALITY':
            if (can('hotel.housekeeping.manage')) {
                return [['Room tasks', await db.hotelHousekeepingTask.count({ where: {
                    businessProfileId, employeeId,
                    ...(locationId ? { room: { is: { businessProfileId, locationId } } } : {}),
                    status: { in: ['PENDING', 'IN_PROGRESS', 'FAILED'] },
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
    // Station requests belong to the outlet until an attendant responds.
    return [];
}

// A shared queue is context for this shift. It must never become a personal
// handover obligation, a sale or a claim that fuel has been dispensed.
async function stationActivity(db, employee, shift, now) {
    if (employee.businessProfile.category !== 'FUEL' || !shift.locationId ||
        !shift.clockInTime || shift.clockInTime > now) return [];
    const { businessProfileId, userId } = employee;
    const access = await resolveOutletScope(db, { userId, businessProfileId, now, strictAssignments: true });
    if (!access.can('fuel.board.manage', shift.locationId)) return [];
    const station = await db.businessLocation.findFirst({
        where: {
            id: shift.locationId, businessProfileId, isActive: true,
            businessProfile: { category: 'FUEL', isSuspended: false, isPausedByOwner: false, isPubliclyDiscoverable: true },
        },
        select: { id: true },
    });
    if (!station) return [];
    const common = { locationId: station.id, cancelledAt: null, userId: { not: userId } };
    const [waiting, answered] = await Promise.all([
        db.fuelRequest.count({ where: { ...common, acknowledgedAt: null, expiresAt: { gt: now } } }),
        db.fuelRequest.count({ where: {
            ...common, acknowledgedBy: userId, acknowledgedAt: { gte: shift.clockInTime, lte: now },
        } }),
    ]);
    return [['Waiting at station', waiting], ['You acknowledged', answered]];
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
        select: { id: true, businessProfileId: true, userId: true, roleAssignments: { include: { role: true } }, businessProfile: { select: { category: true } } },
    });
    if (!employee) refuse(403, 'You are not on staff here.');
    const scope = { businessProfileId, employeeId: employee.id, userId };
    const shift = await db.shift.findFirst({
        where: { ...scope, id: shiftId, ...OPEN_SHIFT }, select: { id: true, locationId: true, clockInTime: true },
    });
    if (!shift) refuse(404, 'This shift is not open here.');

    // Ghana's calendar day is UTC. An overnight shift stays visible after midnight.
    const start = new Date(now);
    start.setUTCHours(0, 0, 0, 0);
    const tomorrow = new Date(start.getTime() + 86400000);
    const [upcoming, cover, assignments, station] = await Promise.all([
        db.shift.count({ where: { ...scope, status: 'SCHEDULED', startTime: { gt: now, lt: tomorrow } } }),
        db.shiftSwap.count({ where: {
            businessProfileId, requestingEmployeeId: employee.id, requestingUserId: userId,
            status: 'PENDING', requestingShift: { businessProfileId, status: 'SCHEDULED', startTime: { gt: now } },
        } }),
        duties(db, employee, shift, now),
        stationActivity(db, employee, shift, now),
    ]);
    const checks = [['Pending cover requests', cover], ...assignments];
    return {
        businessProfileId, shiftId,
        metrics: [['Later today', upcoming, 'LATER_TODAY'], ['Cover requests', cover, 'COVER_REQUESTS'],
            ...assignments, ...station].map(([label, value, source]) => ({ label, value, ...(source ? { source } : {}) })),
        checked: checks.map(([label]) => label),
        items: checks.filter(([, count]) => count > 0).map(([label, count]) => ({ text: label + ': ' + count })),
    };
}

module.exports = { shiftBrief };
