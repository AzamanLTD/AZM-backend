'use strict';

const { ALL_PERMISSION_KEYS } = require('../../config/permissionTemplates');
const { BUSINESS_HEADER, requestedBusinessIdOf } = require('../businessSelection');
const { StoryError } = require('../storyError');
const { employeeRights } = require('./effectiveRights');
const { scopeOf } = require('./outletScope');

const RIGHT = 'hotel.events.admit';
const employeeFields = {
    businessProfileId: true, permissions: true, status: true, role: true,
    roleAssignments: { include: { role: true } },
};

// Posters belong to the hotel, not a particular outlet. An outlet grant
// alone cannot open the hotel's report or operate its door.
function canAdmit(employee, now) {
    if (employee?.status !== 'ACTIVE') return false;
    // Access management revokes a right in the stored set. An old role
    // assignment must never put that revoked right back.
    if (!employee.permissions.includes(RIGHT) && !employee.permissions.includes('*')) return false;
    const assignments = employee.roleAssignments;
    if (!Array.isArray(assignments) || assignments.some(a => !a.role || a.businessProfileId !== employee.businessProfileId ||
        (a.role.businessProfileId !== null && a.role.businessProfileId !== employee.businessProfileId))) return false;
    const rights = employeeRights(employee, now);
    if (assignments.length && rights.source !== 'assignments') return false;
    return scopeOf(rights).can(RIGHT, null);
}

// Both the mobile profile and the portal staff profile use this projection.
// Keep other rights untouched. Recheck at every attendance request below.
async function withStayEventAccess(db, { userId, businessProfileId, permissions }) {
    const wildcard = permissions.includes('*');
    if (!wildcard && !permissions.includes(RIGHT)) return permissions;
    const employee = await db.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId } },
        select: {
            ...employeeFields,
            businessProfile: { select: { isSuspended: true, category: true, userId: true } },
        },
    });
    const hotel = employee?.businessProfile;
    const allowed = hotel?.category === 'HOSPITALITY' && !hotel.isSuspended &&
        (hotel.userId === userId || canAdmit(employee));
    if (allowed) return permissions;
    return (wildcard ? ALL_PERMISSION_KEYS : permissions).filter(key => key !== RIGHT);
}

function denied() {
    throw new StoryError(403, 'EVENT_PERMISSION', 'Choose a hotel where you can admit event guests.');
}

// Used only in a transaction. A report has one repeatable-read snapshot.
// When scanning, hold the venue, employee and grants through admission so
// a suspension, role change or reassignment cannot race the write.
async function authoriseDoor(tx, req, businessProfileId, { write = false } = {}) {
    const userId = req.user?.id;
    if (!Number.isInteger(userId) || userId < 1 || req.adminBusinessScope ||
        !businessProfileId || requestedBusinessIdOf(req) !== businessProfileId ||
        req.headers[BUSINESS_HEADER] !== businessProfileId) denied();
    if (write) {
        const [locked] = await tx.$queryRaw`SELECT id FROM "BusinessProfile" WHERE id = ${businessProfileId} FOR SHARE`;
        if (!locked) denied();
    }
    const hotel = await tx.businessProfile.findFirst({
        where: { id: businessProfileId, category: 'HOSPITALITY', isSuspended: false },
        select: { userId: true },
    });
    if (!hotel) denied();
    if (hotel.userId === userId) return null;
    if (write) {
        const [person] = await tx.$queryRaw`
            SELECT id FROM "BusinessEmployee" WHERE "businessProfileId" = ${businessProfileId}
            AND "userId" = ${userId} AND status = 'ACTIVE' FOR UPDATE`;
        if (!person) denied();
        await tx.$queryRaw`
            SELECT a.id FROM "EmployeeRoleAssignment" a JOIN "BusinessRole" r ON r.id = a."roleId"
            WHERE a."employeeId" = ${person.id} ORDER BY r.id, a.id FOR SHARE OF a, r`;
    }
    const employee = await tx.businessEmployee.findUnique({
        where: { businessProfileId_userId: { businessProfileId, userId } }, select: employeeFields,
    });
    if (!canAdmit(employee)) denied();
    // A timed grant may expire while the scanner waits for the poster lock.
    return now => { if (!canAdmit(employee, now)) denied(); };
}

module.exports = { RIGHT, withStayEventAccess, authoriseDoor };
