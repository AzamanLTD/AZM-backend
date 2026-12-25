// 📁 services/businessOS/timeOffService.js
// services/businessOS/timeOffService.js
// =============================================================================
// Time-Off Request Service — sick, vacation, personal, emergency, unpaid.
// =============================================================================

const { TimeOffType } = require('@prisma/client');
const { EMPLOYEE_PEER_SELECT, OWN_EMPLOYEE_OMIT } = require('./employeeFields');

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const startOfDay = (at) => { const d = new Date(at); d.setUTCHours(0, 0, 0, 0); return d; };
// Time off is whole days: the last day is off until midnight (Ghana is UTC).
const endOfDay = (at) => { const d = new Date(at); d.setUTCHours(23, 59, 59, 999); return d; };
const REASON_MAX = 500; // TimeOffRequest.reason VarChar(500)

class TimeOffService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    async requestTimeOff({ businessProfileId, employeeId, type, startDate, endDate, reason, supportingDocUrl }) {
        const employee = await this.prisma.businessEmployee.findUnique({
            where: { id: employeeId },
        });
        if (!employee) throw new Error('Employee not found.');
        if (employee.businessProfileId !== businessProfileId) {
            throw new Error('Employee does not belong to this business.');
        }

        const [from, to] = [startDate, endDate].map((value) => (value === undefined || value === null || value === '' ? new Date(NaN) : new Date(value)));
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw refuse(400, 'INVALID_DATES', 'Choose the first and the last day.');
        if (to < from) throw refuse(400, 'INVALID_DATES', 'The last day must not be before the first day.');
        if (!Object.values(TimeOffType).includes(type)) throw refuse(400, 'INVALID_TYPE', 'Choose what kind of time off it is.');
        if (reason !== undefined && reason !== null && (typeof reason !== 'string' || reason.length > REASON_MAX)) {
            throw refuse(400, 'INVALID_REASON', `Keep the reason under ${REASON_MAX} characters.`);
        }
        const same = await this.prisma.timeOffRequest.findFirst({
            where: {
                businessProfileId, employeeId, status: { in: ['PENDING', 'APPROVED'] },
                startDate: { lte: endOfDay(to) }, endDate: { gte: startOfDay(from) },
            },
            select: { status: true },
        });
        if (same) {
            throw refuse(409, 'TIME_OFF_OVERLAP', same.status === 'APPROVED'
                ? 'Some of these days are already off.' : 'Some of these days are already asked for.');
        }

        return this.prisma.timeOffRequest.create({
            data: {
                businessProfileId,
                employeeId,
                userId: employee.userId,
                type,
                startDate: from,
                endDate: to,
                reason,
            },
        });
    }

    /** How many shifts are planned for somebody in the days of this request. */
    async shiftsDuring({ businessProfileId, employeeId, startDate, endDate }) {
        return this.prisma.shift.count({
            where: { businessProfileId, employeeId, status: 'SCHEDULED', startTime: { lte: endOfDay(endDate) }, endTime: { gt: startOfDay(startDate) } },
        });
    }

    /** The person takes back their own request: a waiting one, or approved days that have not begun. */
    async withdrawTimeOff(requestId, { userId, businessProfileId = null, now = new Date() }) {
        const mine = { id: String(requestId), userId, ...(businessProfileId ? { businessProfileId } : {}) };
        const request = await this.prisma.timeOffRequest.findFirst({ where: mine });
        if (!request) throw refuse(404, 'TIME_OFF_NOT_FOUND', 'Time-off request not found.');
        if (request.status === 'CANCELLED') return request;
        const done = await this.prisma.timeOffRequest.updateMany({
            where: { ...mine, OR: [{ status: 'PENDING' }, { status: 'APPROVED', startDate: { gt: now } }] },
            data: { status: 'CANCELLED' },
        });
        const after = await this.prisma.timeOffRequest.findFirst({ where: mine });
        if (done.count !== 1 && after?.status !== 'CANCELLED') {
            throw refuse(409, 'TIME_OFF_CLOSED', after?.status === 'APPROVED' ? 'These days have already begun.' : 'This request has already been answered.');
        }
        return after;
    }

    async _resolveApprovalScope(approverId, request) {
        const approver = await this.prisma.user.findUnique({
            where: { id: Number(approverId) },
            select: { role: true },
        });
        if (approver?.role === 'ADMIN') return { isAdmin: true, isOwner: false, employee: null };

        const businessProfile = await this.prisma.businessProfile.findUnique({
            where: { id: request.businessProfileId },
            select: { userId: true },
        });
        if (businessProfile?.userId === Number(approverId)) {
            return { isAdmin: false, isOwner: true, employee: null };
        }

        const employee = await this.prisma.businessEmployee.findFirst({
            where: {
                userId: Number(approverId),
                businessProfileId: request.businessProfileId,
                status: 'ACTIVE',
            },
            select: { id: true, businessProfileId: true },
        });
        if (!employee) {
            throw new Error('You are not authorized to resolve this business time-off request.');
        }
        return { isAdmin: false, isOwner: false, employee };
    }

    /**
     * `businessProfileId` is the business the right to decide was checked at.
     * A request of any other business is answered as if it did not exist, so a
     * right held at one workplace never decides anything at another.
     */
    async approveTimeOff(requestId, approverId, managerNote, businessProfileId) {
        const request = await this.prisma.timeOffRequest.findUnique({
            where: { id: requestId },
            select: { id: true, businessProfileId: true, status: true, employeeId: true },
        });
        if (!request || (businessProfileId && request.businessProfileId !== businessProfileId)) {
            throw new Error('Time-off request not found.');
        }
        if (request.status !== 'PENDING') throw new Error('Request is no longer pending.');

        const scope = await this._resolveApprovalScope(approverId, request);
        if (scope.employee?.id === request.employeeId) {
            throw new Error('Employees cannot approve their own time-off request.');
        }

        const transitioned = await this.prisma.timeOffRequest.updateMany({
            where: {
                id: requestId,
                businessProfileId: request.businessProfileId,
                status: 'PENDING',
            },
            data: {
                status: 'APPROVED',
                managerNote,
            },
        });
        if (transitioned.count !== 1) throw new Error('Request is no longer pending.');

        return this.prisma.timeOffRequest.findUnique({ where: { id: requestId } });
    }

    async rejectTimeOff(requestId, approverId, managerNote, businessProfileId) {
        const request = await this.prisma.timeOffRequest.findUnique({
            where: { id: requestId },
            select: { id: true, businessProfileId: true, status: true, employeeId: true },
        });
        if (!request || (businessProfileId && request.businessProfileId !== businessProfileId)) {
            throw new Error('Time-off request not found.');
        }
        if (request.status !== 'PENDING') throw new Error('Request is no longer pending.');

        const scope = await this._resolveApprovalScope(approverId, request);
        if (scope.employee?.id === request.employeeId) {
            throw new Error('Employees cannot reject their own time-off request.');
        }

        const transitioned = await this.prisma.timeOffRequest.updateMany({
            where: {
                id: requestId,
                businessProfileId: request.businessProfileId,
                status: 'PENDING',
            },
            data: {
                status: 'REJECTED',
                managerNote,
            },
        });
        if (transitioned.count !== 1) throw new Error('Request is no longer pending.');

        return this.prisma.timeOffRequest.findUnique({ where: { id: requestId } });
    }

    // viewer ({ userId, permissions }, server-resolved): the list is open to
    // shifts.view, which every default role holds, so coworkers read each
    // other's leave reasons (often medical or family) and the manager's note
    // on the decision. The reason and the manager's note are kept only for
    // the person who asked, the owner (or a full-access admin) and those who
    // decide time off (shifts.approve_timeoff); for anyone else both are left
    // out. Without a viewer (internal callers) rows are unchanged.
    async getTimeOffRequests(businessProfileId, { employeeId, status, type } = {}, { viewer = null } = {}) {
        const where = { businessProfileId };
        if (employeeId) where.employeeId = employeeId;
        if (status) where.status = status;
        if (type) where.type = type;

        const rows = await this.prisma.timeOffRequest.findMany({
            where,
            include: {
                employee: { select: EMPLOYEE_PEER_SELECT },
            },
            orderBy: { createdAt: 'desc' },
        });
        if (!viewer) return rows;
        const perms = Array.isArray(viewer.permissions) ? viewer.permissions : [];
        if (perms.includes('*') || perms.includes('shifts.approve_timeoff')) return rows;
        return rows.map((row) => {
            if (row.userId != null && row.userId === viewer.userId) return row;
            const { reason: _reason, managerNote: _managerNote, ...rest } = row;
            return rest;
        });
    }

    // The caller's own requests: at one workplace when it is named, else at all.
    async getUserTimeOffRequests(userId, businessProfileId) {
        const employees = await this.prisma.businessEmployee.findMany({
            where: { userId, ...(businessProfileId ? { businessProfileId } : {}) },
            select: { id: true },
        });
        const employeeIds = employees.map(e => e.id);

        return this.prisma.timeOffRequest.findMany({
            where: { employeeId: { in: employeeIds } },
            include: {
                // The caller's own employee record: all but the PIN hash.
                employee: {
                    omit: OWN_EMPLOYEE_OMIT,
                    include: {
                        businessProfile: { select: { businessName: true } },
                    },
                },
            },
            orderBy: { createdAt: 'desc' },
        });
    }
}

module.exports = { TimeOffService };
