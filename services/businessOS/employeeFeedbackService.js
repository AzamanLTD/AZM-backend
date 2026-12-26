// 📁 services/businessOS/employeeFeedbackService.js
// services/businessOS/employeeFeedbackService.js
// =============================================================================
// Employee Feedback & Rating Service — peer feedback, manager ratings,
// and 360-degree review system.
// =============================================================================

// The other employee beside feedback: never the PIN hash, pay or contacts.
const { EMPLOYEE_PEER_SELECT } = require('./employeeFields');

// Feedback as anyone but its giver may see it. The giver is named only when
// they chose to be (isAnonymous false). Anonymous feedback, and older feedback
// whose choice was never stored (null), goes out with no giver id of any kind.
const withoutHiddenGiver = (row) => {
    if (row.isAnonymous === false) return row;
    const { giverEmployeeId: _employee, givenByUserId: _user, givenByUser: _account, ...rest } = row;
    return { ...rest, isAnonymous: row.isAnonymous ?? null, giverEmployee: null };
};

const SERIALIZABLE_RETRY_LIMIT = 3;
const SERIALIZABLE_BACKOFF_MS = 10;

const { isTransactionConflict: isSerializableConflict } = require('../../utils/transactionConflict');

const waitForRetry = (attempt) => new Promise((resolve) => {
    setTimeout(resolve, SERIALIZABLE_BACKOFF_MS * (2 ** attempt));
});

class EmployeeFeedbackService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    async createFeedback({ businessProfileId, fromEmployeeId, toEmployeeId, rating, tags = [], comment, isAnonymous = false, shiftId }) {
        // Refused rather than guessed: a misread choice would name the giver.
        if (typeof isAnonymous !== 'boolean') {
            throw new Error('isAnonymous must be true or false.');
        }
        if (fromEmployeeId === toEmployeeId) {
            throw new Error('Cannot give feedback to yourself.');
        }

        const [fromEmployee, toEmployee] = await Promise.all([
            this.prisma.businessEmployee.findUnique({ where: { id: fromEmployeeId } }),
            this.prisma.businessEmployee.findUnique({ where: { id: toEmployeeId } }),
        ]);

        if (!fromEmployee || !toEmployee) throw new Error('Employee not found.');
        if (fromEmployee.businessProfileId !== businessProfileId || toEmployee.businessProfileId !== businessProfileId) {
            throw new Error('Both employees must belong to the same business.');
        }

        for (let attempt = 0; attempt < SERIALIZABLE_RETRY_LIMIT; attempt += 1) {
            try {
                return await this.prisma.$transaction(async (tx) => {
                    const feedback = await tx.employeeFeedback.create({
                        data: {
                            businessProfileId,
                            giverEmployeeId: fromEmployeeId,
                            receiverEmployeeId: toEmployeeId,
                            givenByUserId: fromEmployee.userId,
                            receivedByUserId: toEmployee.userId,
                            rating,
                            tags,
                            comment,
                            isAnonymous,
                            periodStart: new Date(Date.now() - 30 * 86400000), // Default 30 days
                            periodEnd: new Date(),
                        },
                    });

                    // Recalculate only this business's feedback so another business can
                    // never influence the employee's rating or ratingCount.
                    // Serializable isolation prevents concurrent submissions from both
                    // observing an incomplete history and writing a stale aggregate.
                    const allFeedback = await tx.employeeFeedback.findMany({
                        where: {
                            businessProfileId,
                            receiverEmployeeId: toEmployeeId,
                        },
                        select: { rating: true },
                    });
                    const avgRating = allFeedback.length > 0
                        ? allFeedback.reduce((s, f) => s + f.rating, 0) / allFeedback.length
                        : 0;

                    const updated = await tx.businessEmployee.updateMany({
                        where: { id: toEmployeeId, businessProfileId },
                        data: {
                            rating: Math.round(avgRating * 100) / 100,
                            ratingCount: allFeedback.length,
                        },
                    });
                    if (!updated.count) throw new Error('Employee no longer belongs to this business.');

                    return feedback;
                }, { isolationLevel: 'Serializable' });
            } catch (error) {
                if (!isSerializableConflict(error) || attempt === SERIALIZABLE_RETRY_LIMIT - 1) {
                    throw error;
                }
                await waitForRetry(attempt);
            }
        }

        // The loop above always either returns or throws. This is unreachable,
        // but keeps the method total if the retry policy is changed later.
        throw new Error('Feedback transaction failed after retries.');
    }

    // r32 audit item C — read tenancy. Feedback reads resolve the target
    // employee INSIDE the effective business and scope the query to that
    // business. A foreign employee id can never leak another tenant's
    // feedback: the target is refused before the read.
    async getFeedbackForEmployee(employeeId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const employee = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true },
        });
        if (!employee) throw new Error('Employee not found.');
        const rows = await this.prisma.employeeFeedback.findMany({
            where: { receiverEmployeeId: employeeId, businessProfileId },
            include: {
                giverEmployee: { select: EMPLOYEE_PEER_SELECT },
            },
            orderBy: { createdAt: 'desc' },
        });
        return rows.map(withoutHiddenGiver);
    }

    // Being on this list names the giver, so it holds only feedback given
    // under their name. The giver alone (viewerUserId) sees all they gave.
    async getFeedbackByEmployee(employeeId, businessProfileId, viewerUserId) {
        if (!businessProfileId) throw new Error('Business profile context is required.');
        const employee = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true, userId: true },
        });
        if (!employee) throw new Error('Employee not found.');
        const isGiver = viewerUserId != null && employee.userId === viewerUserId;
        return this.prisma.employeeFeedback.findMany({
            where: { giverEmployeeId: employeeId, businessProfileId, ...(isGiver ? {} : { isAnonymous: false }) },
            include: {
                receiverEmployee: { select: EMPLOYEE_PEER_SELECT },
            },
            orderBy: { createdAt: 'desc' },
        });
    }

    async getBusinessFeedbackSummary(businessProfileId) {
        const employees = await this.prisma.businessEmployee.findMany({
            where: { businessProfileId },
            select: {
                id: true,
                role: true,
                rating: true,
                ratingCount: true,
                user: { select: { username: true, displayName: true } },
            },
        });

        const totalFeedback = await this.prisma.employeeFeedback.count({
            where: { businessProfileId },
        });

        const avgRating = employees.length > 0
            ? employees.filter(e => e.rating > 0).reduce((s, e) => s + Number(e.rating), 0) /
              (employees.filter(e => e.rating > 0).length || 1)
            : 0;

        return {
            totalEmployees: employees.length,
            totalFeedback,
            avgRating: Math.round(avgRating * 100) / 100,
            employees: employees
                .filter(e => e.ratingCount > 0)
                .sort((a, b) => Number(b.rating) - Number(a.rating)),
        };
    }
}

module.exports = { EmployeeFeedbackService, withoutHiddenGiver };