// 📁 services/businessOS/employeeService.js
// services/businessOS/employeeService.js
// =============================================================================
// Employee Management Service — core CRUD, role/permission management,
// EWA (Earned Wage Access), and employee stats tracking.
//
// All methods take a PrismaClient as the first arg so they can be used
// from both route controllers and test suites.
// =============================================================================

const ledger = require('../ledgerService');
const logger = require('../../src/config/logger');
const { PrismaClient, Prisma } = require('@prisma/client');
const { EwaService } = require('./ewaService');
const { withoutHiddenGiver } = require('./employeeFeedbackService');
const { findActiveEmployment } = require('../businessSelection');
const { earningsOf, payrollRows } = require('./cediPay');
const { OPEN_SHIFT } = require('./shiftService');
const { EMPLOYEE_ROLE_TEMPLATES, normalizePermissions, ASSIGNABLE_EMPLOYEE_ROLES, ALL_PERMISSION_KEYS } = require('../../config/permissionTemplates');
const { EMPLOYEE_PEER_SELECT, OWN_EMPLOYEE_OMIT, employeeOmit, holdsPayRight, answerOmit } = require('./employeeFields');
const { personName } = require('../names/personName');

// r26/P0-2 — OWNER is never assignable through the employee service. The
// business owner's authority derives from BusinessProfile ownership
// (bp.userId), not from an employee row; the OWNER template's own contract
// says "Cannot be assigned to non-owners", and this is where that contract
// is ENFORCED (fail closed at the authoritative service boundary — never
// only in the UI).
const assertAssignableRole = (role) => {
    if (role === 'OWNER') {
        throw new Error('OWNER is not an assignable employee role — owner authority derives from business ownership. Refusing.');
    }
    if (!ASSIGNABLE_EMPLOYEE_ROLES.includes(role)) {
        throw new Error(`Unknown employee role "${role}". Allowed: ${ASSIGNABLE_EMPLOYEE_ROLES.join(', ')}`);
    }
    return role;
};

// r26/P0-3 — the generic employee PATCH (employees.update authority) may only
// touch profile/compensation/role fields. Permission mutations belong to the
// dedicated permission-authority method (employees.permissions); status and
// termination transitions belong to the terminate authority
// (employees.terminate). Smuggling any of these through the generic update is
// a hard, explicit failure — never a silent ignore.
const EMPLOYEE_UPDATE_FORBIDDEN_FIELDS = ['role', 'permissions', 'status', 'terminationDate'];
// r26/P0-B (follow-up review): `role` is FORBIDDEN on the generic update —
// a role change reseeds the permission set, which is an authority-bearing
// mutation. It lives on the dedicated role authority (updateRole) behind
// employees.permissions, with its own delegation ceiling.
const EMPLOYEE_UPDATE_ALLOWED_FIELDS = ['title', 'department', 'payrollType', 'salaryAmount', 'hourlyRate', 'salaryAmountGhs', 'hourlyRateGhs', 'paymentPreference', 'emergencyContact', 'notes', 'ewaEligible'];
// Pay fields decide how much of the owner's money an employee earns and can
// draw early (EWA). Changing them needs the payroll right (payroll.process),
// and nobody but the owner changes their own: a manager holding
// employees.update could otherwise raise their own rate and draw it.
const EMPLOYEE_PAY_FIELDS = ['payrollType', 'salaryAmount', 'hourlyRate', 'salaryAmountGhs', 'hourlyRateGhs', 'ewaEligible'];
// Each older USDC column with the cedi column that decides when it is filled.
const PAY_IN_CEDIS = [['salaryAmount', 'salaryAmountGhs'], ['hourlyRate', 'hourlyRateGhs']];
const PAY_AMOUNTS = PAY_IN_CEDIS.flat();
const PAY_AUTHORITY = 'payroll.process';

// r26/P0-B (follow-up review) — ROLE CHANGES ARE AUTHORITY-BEARING. Changing
// an employee's role reseeds their permission set from the role template, so
// it can never ride the ordinary profile-update authority (employees.update).
// The existing canonical permission-authority key (employees.permissions,
// "Change permissions") serves as the role-management authority: a role
// reseed IS a permission mutation. No new catalog key is needed.
const ROLE_CHANGE_AUTHORITY = 'employees.permissions';

// r26/P0-A (follow-up review) — shared delegation-ceiling assertion. A
// non-unlimited actor may only mint a set that is a subset of their own
// effective permissions. Used by BOTH creation (addEmployee — fresh set,
// every key must be held by the actor) and role changes (updateRole — the
// resulting template must sit inside the actor's ceiling).
const assertWithinCeiling = (granted, actor, contextLabel) => {
    const actorPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
    if (actorPerms.includes('*')) return; // owner/admin: unlimited
    const ceiling = new Set(normalizePermissions(actorPerms));
    const beyond = granted.filter((perm) => !ceiling.has(perm));
    if (beyond.length > 0) {
        throw new Error(
            `${contextLabel}: delegation ceiling exceeded — you cannot grant permission(s) you do not hold (${beyond.join(', ')}).`
        );
    }
};

// Who a manager may act ON. Suspending, terminating, editing someone and
// resetting their kiosk PIN act on a person, and the actor's own right was
// the only check: a manager could suspend another manager, or reset a
// superior's PIN and clock in as them. Now, unless the actor is the owner or
// a full-access admin: never yourself, only someone whose every right the
// actor also holds (the same ceiling as granting rights), and never somebody
// who manages people themselves: two managers with equal rights could
// otherwise pause, strip or remove each other.
const MANAGES_PEOPLE = ['employees.permissions', 'employees.terminate'];
const assertMayManage = (target, actor, contextLabel) => {
    const actorPerms = Array.isArray(actor && actor.permissions) ? actor.permissions : [];
    if (actorPerms.includes('*')) return;
    if (target.userId != null && actor && target.userId === actor.id) {
        throw Object.assign(new Error(`${contextLabel}: you can't do this to yourself. Ask the owner.`),
            { statusCode: 403, code: 'SELF_ACTION_FORBIDDEN' });
    }
    const targetPerms = Array.isArray(target.permissions) ? target.permissions : [];
    const ceiling = new Set(normalizePermissions(actorPerms));
    const above = targetPerms.includes('*') ? ['*'] : normalizePermissions(targetPerms).filter((p) => !ceiling.has(p));
    if (above.length > 0) {
        throw Object.assign(new Error(`${contextLabel}: this person holds rights you don't (${above.join(', ')}). Ask the owner.`),
            { statusCode: 403, code: 'ABOVE_YOUR_AUTHORITY' });
    }
    if (normalizePermissions(targetPerms).some((p) => MANAGES_PEOPLE.includes(p))) {
        throw Object.assign(new Error('Only the owner can change this person.'), { statusCode: 403, code: 'OWNER_ONLY' });
    }
};

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const refuseIfLeft = (row) => {
    if (row.status === 'TERMINATED') throw refuse(409, 'PERSON_LEFT', 'This person no longer works here. Bring them back first.');
};

// r26/P0-A — the actor context is REQUIRED for any authority-bearing
// mutation (creation, role change, permission change). Fail closed when absent.
const requireActor = (actor, contextLabel) => {
    if (!actor || actor.id == null) {
        throw new Error(`${contextLabel} requires the authenticated actor context. Refusing.`);
    }
    return actor;
};

// Default permissions by role
// ── Role defaults (Module 01) ─────────────────────────────────────────────────
// Dotted-key permission defaults sourced from the canonical catalog
// (config/permissionTemplates.js). The previous legacy snake_case vocabulary
// ("manage_employees", "view_finance", ...) never matched any
// requirePermission('employees.manage') route key, so seeded defaults were
// inert — employees created with them could not pass any permission check.
const ROLE_PERMISSIONS = Object.fromEntries(
    Object.entries(EMPLOYEE_ROLE_TEMPLATES).map(([role, tpl]) => [role, tpl.permissions]),
);

class EmployeeService {
    constructor(prisma) {
        this.prisma = prisma;
    }

    // ── Create / Add Employee ──────────────────────────────────────────────
    // The business owner adds an employee by their Azaman user ID (or AZM-ID).
    // This links the user's consumer account to the business as an employee.
    // r39/P1 — exact pay-field parsing with a clean 400 for bad input.
    _parsePayField(value, field) {
        try {
            return ledger.toExactDecimal(String(value), field);
        } catch (e) {
            const err = new Error(`${field} must be a non-negative exact decimal (<= 8 decimals).`);
            err.status = 400;
            throw err;
        }
    }

    async addEmployee({ businessProfileId, userId, azmId, role = 'STAFF', title, department, payrollType = 'SALARY', salaryAmount, hourlyRate, salaryAmountGhs, hourlyRateGhs, paymentPreference = 'AZAMAN_BALANCE', permissions, emergencyContact, notes }, { actor } = {}) {
        // r26/P0-2: an employee row may never carry OWNER (fail closed).
        assertAssignableRole(role);
        // r26/P0-A (follow-up review) — CREATION DELEGATION CEILING.
        // The caller-supplied (or role-default) permission set is the set
        // this employee will hold: every key must be canonical, never
        // wildcard, and — unless the actor is the owner/admin — within the
        // actor's own effective ceiling. A creator can never mint authority
        // they do not hold.
        requireActor(actor, 'Employee creation');
        const candidatePermissions = normalizePermissions(
            permissions || ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.STAFF,
        );
        if (candidatePermissions.includes('*')) {
            throw new Error("Wildcard ('*') is reserved for business owners and admins — it cannot be granted to an employee. Refusing.");
        }
        const unknownKeys = candidatePermissions.filter((perm) => !ALL_PERMISSION_KEYS.includes(perm));
        if (unknownKeys.length > 0) {
            throw new Error(`Unknown permission key(s): ${unknownKeys.join(', ')}. Grants must use the canonical catalog.`);
        }
        // Role defaults count too: a lower-authority actor cannot select a
        // role whose template grants permissions beyond their own authority.
        assertWithinCeiling(candidatePermissions, actor, 'Employee creation');
        // Pay is set with the payroll right (payroll.process), as on the
        // update (EMPLOYEE_PAY_FIELDS). Creation took salary, hourly rate and
        // pay type from anyone with employees.create, so a manager without
        // the payroll right could hire someone at any rate. Leaving pay
        // unset (no amount, the default SALARY type) needs no payroll right.
        const given = (v) => v !== undefined && v !== null && v !== '' && Number(v) !== 0;
        const setsPay = [salaryAmount, hourlyRate, salaryAmountGhs, hourlyRateGhs].some(given) || (payrollType !== undefined && payrollType !== 'SALARY');
        const creatorPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
        if (setsPay && !creatorPerms.includes('*') && !normalizePermissions(creatorPerms).includes(PAY_AUTHORITY)) {
            throw Object.assign(new Error('Setting pay needs the payroll permission (Process payroll). Add the employee without pay, or ask someone who holds it.'),
                { statusCode: 403, code: 'PAY_AUTHORITY_REQUIRED' });
        }
        // ── Module 01: resolve the worker's identity ─────────────────────────
        // The portal's "AZM-ID" field is the worker's Azaman @username (or
        // email). Accept a numeric userId as before, and additionally resolve
        // a string handle (username first, then email) to the real user row.
        let resolvedUserId = userId;
        if (typeof userId !== 'number') {
            const handle = String(azmId ?? userId ?? '').trim().replace(/^@/, '');
            if (!handle) throw new Error('User not found. Provide the employee\'s Azaman username, email, or user ID.');
            let user = await this.prisma.user.findUnique({ where: { username: handle } });
            if (!user && handle.includes('@')) {
                user = await this.prisma.user.findUnique({ where: { email: handle } });
            }
            if (!user) throw new Error(`No Azaman account found for "${handle}".`);
            resolvedUserId = user.id;
        }
        userId = resolvedUserId;

        // The actor must belong to the business they are adding to: its owner,
        // or an active member of its staff (the route has already checked the
        // right itself). Without this, someone with rights at one business
        // could name another business's id. This is the guarantee the removed
        // "already employed elsewhere" refusal used to provide by accident.
        const target = await this.prisma.businessProfile.findUnique({ where: { id: businessProfileId }, select: { id: true, userId: true } });
        if (!target) throw new Error('Business not found.');
        if (target.userId !== actor.id && !actor.adminScoped) {
            const actorRow = await this.prisma.businessEmployee.findUnique({
                where: { businessProfileId_userId: { businessProfileId, userId: actor.id } },
                select: { status: true },
            });
            if (!actorRow || actorRow.status !== 'ACTIVE') {
                throw Object.assign(new Error('You can only add employees to a business you own or work for.'), { statusCode: 403, code: 'BUSINESS_NOT_ALLOWED' });
            }
        }

        // Check if user is already an employee of this business
        const existing = await this.prisma.businessEmployee.findUnique({
            where: { businessProfileId_userId: { businessProfileId, userId } },
        });
        if (existing?.status === 'TERMINATED') {
            throw refuse(409, 'WORKED_HERE_BEFORE', 'This person worked here before. Bring them back instead.');
        }
        if (existing) {
            throw new Error('User is already an employee of this business.');
        }

        // A person may work at several businesses (owner decision, 13 Dec 2026):
        // each employment is its own row with its own pay, wage advance, PIN and
        // rights, and every lookup of "the" employee names the business (see
        // services/businessSelection). The one-employment-per-business rule
        // above stays.

        // Verify the user exists
        const user = await this.prisma.user.findUnique({ where: { id: userId } });
        if (!user) throw new Error('User not found.');

        // The validated candidate set (canonical keys, within ceiling).
        const finalPermissions = candidatePermissions;

        // r39/P1 — Convert salaryAmount/hourlyRate to EXACT Decimals via the
        // canonical parser (never parseFloat into a DECIMAL(20,8) column:
        // floats lose the 8dp authority and can serialize as exponents).
        // Over-precision and negative pay inputs are rejected explicitly.
        const salaryDecimal = salaryAmount ? this._parsePayField(salaryAmount, 'salaryAmount') : null;
        const hourlyDecimal = hourlyRate ? this._parsePayField(hourlyRate, 'hourlyRate') : null;
        const inCedis = Object.fromEntries(Object.entries({ salaryAmountGhs, hourlyRateGhs })
            .filter(([, value]) => value !== undefined && value !== null)
            .map(([field, value]) => [field, this._parsePayField(value, field)]));

        const employee = await this.prisma.businessEmployee.create({
            data: {
                businessProfileId,
                userId,
                role,
                title,
                department,
                payrollType,
                salaryAmount: salaryDecimal,
                hourlyRate: hourlyDecimal,
                ...inCedis,
                paymentPreference,
                permissions: finalPermissions,
                emergencyContact,
                notes,
            },
            omit: employeeOmit(actor.permissions),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true } },
            },
        });

        return employee;
    }

    // ── Get Employee by ID ─────────────────────────────────────────────────
    // Business profile is part of the authorization boundary; callers must
    // provide the server-derived tenant ID instead of relying on employee ID.
    // viewerPermissions: the caller's resolved rights. Pay columns and payroll
    // records go only to payroll staff (employeeFields.js).
    async getEmployee(employeeId, businessProfileId, { viewerPermissions = [] } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        const employee = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            omit: employeeOmit(viewerPermissions),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true } },
                shifts: { orderBy: { shiftDate: 'desc' }, take: 10 },
                ...(holdsPayRight(viewerPermissions)
                    ? { payrollRecords: { orderBy: { period: 'desc' }, take: 5 } }
                    : {}),
            },
        });
        if (!employee?.payrollRecords?.length) return employee;
        return { ...employee, payrollRecords: await payrollRows(this.prisma, employee.payrollRecords) };
    }

    // ── Get Employee by Business + User ────────────────────────────────────
    async getEmployeeByUser(businessProfileId, userId) {
        return this.prisma.businessEmployee.findUnique({
            where: { businessProfileId_userId: { businessProfileId, userId } },
        });
    }

    // ── List Employees for a Business ──────────────────────────────────────
    async listEmployees(businessProfileId, { status, role, department } = {}, { viewerPermissions = [] } = {}) {
        const where = { businessProfileId };
        if (status) where.status = status;
        if (role) where.role = role;
        if (department) where.department = department;

        const rows = await this.prisma.businessEmployee.findMany({
            where,
            omit: employeeOmit(viewerPermissions),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true, profilePictureUrl: true } },
                // Clocked in and not out: they are at work now.
                shifts: { where: OPEN_SHIFT, select: { id: true }, take: 1 },
            },
            orderBy: [
                { status: 'asc' }, // ACTIVE first
                { role: 'asc' },
                { hireDate: 'desc' },
            ],
        });
        return rows.map(({ shifts, ...row }) => ({ ...row, atWork: Boolean(shifts?.length) }));
    }

    // ── Update Employee ────────────────────────────────────────────────────
    // actor ({ id, permissions }, server-derived) — the routes always pass it;
    // it decides who may change pay fields (EMPLOYEE_PAY_FIELDS).
    async updateEmployee(employeeId, businessProfileId, updates, { actor = null } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');

        // r26/P0-3 — the generic PATCH has an EXPLICIT, narrow contract.
        // Authority-bearing fields are refused loudly here so the
        // route-level permission split cannot be bypassed through the body.
        for (const forbidden of EMPLOYEE_UPDATE_FORBIDDEN_FIELDS) {
            if (forbidden in updates && updates[forbidden] !== undefined) {
                if (forbidden === 'role') {
                    throw new Error('Role changes are authority-bearing (they reseed the permission set). Use the dedicated role authority (employees.permissions — PATCH /employees/:id/role).');
                }
                if (forbidden === 'permissions') {
                    throw new Error('Permission changes require the dedicated permission authority (employees.permissions).');
                }
                throw new Error(`Employee status/termination changes require the termination authority (employees.terminate). Refusing field "${forbidden}".`);
            }
        }

        const data = {};
        for (const key of EMPLOYEE_UPDATE_ALLOWED_FIELDS) {
            if (key in updates) {
                if (PAY_AMOUNTS.includes(key)) {
                    data[key] = updates[key] !== null
                        ? this._parsePayField(updates[key], key)
                        : null;
                } else {
                    data[key] = updates[key];
                }
            }
        }

        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: {
                id: true, userId: true, permissions: true, ewaEligible: true,
                payrollType: true, salaryAmount: true, hourlyRate: true, salaryAmountGhs: true, hourlyRateGhs: true,
            },
        });
        if (!existing) throw new Error('Employee not found.');
        // A pay field sent with the value it already has is not a change: a
        // client resending the current payrollType (the edit form sends every
        // field) was refused PAY_AUTHORITY_REQUIRED. Unchanged pay fields are
        // dropped; only a real change needs the payroll right.
        //
        // Only for a caller who may already read this pay: a payroll right
        // (payroll.view or payroll.process), the owner or a full-access
        // admin ('*'), or the employee on their own record. For anyone else
        // the answer (200 when the value matched, 403 when not) let them
        // confirm guesses of pay they are not shown; any pay field from
        // them is a pay change and needs the pay right, as before.
        const actorPerms = actor && Array.isArray(actor.permissions) ? actor.permissions : [];
        const mayReadPay = !actor
            || (existing.userId != null && existing.userId === actor.id)
            || holdsPayRight(actorPerms)
            || holdsPayRight(normalizePermissions(actorPerms));
        const samePay = (a, b) => {
            if (a == null || b == null) return a == null && b == null;
            if (Prisma.Decimal.isDecimal(a) || Prisma.Decimal.isDecimal(b)) return new Prisma.Decimal(a).equals(new Prisma.Decimal(b));
            return a === b;
        };
        if (mayReadPay) {
            for (const [usdc, ghs] of PAY_IN_CEDIS) {
                if (existing[ghs] == null) continue;
                if (ghs in data) {
                    // The same cedis again, whatever the rate did since.
                    if (samePay(data[ghs], existing[ghs])) { delete data[usdc]; delete data[ghs]; }
                } else if (usdc in data && existing[usdc] == null && (data[usdc] == null || data[usdc].isZero())) {
                    // An older page sends 0 for a USDC figure there never was.
                    delete data[usdc];
                }
            }
            for (const key of EMPLOYEE_PAY_FIELDS) {
                if (key in data && samePay(data[key], existing[key])) delete data[key];
            }
        }
        // Pay changed in USDC alone (an older page): the cedis agreed before no
        // longer say what this person earns.
        for (const [usdc, ghs] of PAY_IN_CEDIS) {
            if (usdc in data && !(ghs in data) && existing[ghs] != null) data[ghs] = null;
        }
        // Editing someone else: only within your own rights. Your own record
        // you may edit (pay excepted, below).
        if (actor && !(existing.userId != null && existing.userId === actor.id)) {
            assertMayManage(existing, actor, 'Editing this employee');
        }

        const touchesPay = EMPLOYEE_PAY_FIELDS.some((k) => k in data);
        if (touchesPay && actor) {
            const perms = Array.isArray(actor.permissions) ? actor.permissions : [];
            const unlimited = perms.includes('*');
            if (!unlimited && existing.userId != null && existing.userId === actor.id) {
                throw Object.assign(new Error('You cannot change your own pay or early-wage access. Ask the owner.'), { statusCode: 403, code: 'OWN_PAY_LOCKED' });
            }
            if (!unlimited && !normalizePermissions(perms).includes(PAY_AUTHORITY)) {
                throw Object.assign(new Error('Changing pay needs the payroll permission (Process payroll).'), { statusCode: 403, code: 'PAY_AUTHORITY_REQUIRED' });
            }
        }

        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data,
            omit: answerOmit(actor),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true } },
            },
        });
    }

    // ── Remove / Terminate Employee ────────────────────────────────────────
    // Why they left is kept in the record of who did what, not written over
    // the notes managers keep about the person. A kiosk PIN ends with the job.
    async terminateEmployee(employeeId, businessProfileId, reason, { actor = null } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true, userId: true, permissions: true },
        });
        if (!existing) throw new Error('Employee not found.');
        if (actor) assertMayManage(existing, actor, 'Terminating this employee');

        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data: {
                status: 'TERMINATED',
                terminationDate: new Date(),
                pinCode: null,
            },
            omit: answerOmit(actor),
        });
    }

    // Route-compatible alias used by the Business OS API.
    async removeEmployee(employeeId, businessProfileId, reason, opts = {}) {
        return this.terminateEmployee(employeeId, businessProfileId, reason, opts);
    }

    // ── Re-activate Employee ───────────────────────────────────────────────
    async reactivateEmployee(employeeId, businessProfileId, { actor = null } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true },
        });
        if (!existing) throw new Error('Employee not found.');

        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data: {
                status: 'ACTIVE',
                terminationDate: null,
            },
            omit: answerOmit(actor),
        });
    }

    // ── Bring back somebody who left ───────────────────────────────────────
    // With a role again (and rights, when they differ from the role's own),
    // under the same ceiling as adding somebody. Their pay, hours and first
    // day are kept; their old kiosk PIN is not.
    async returnEmployee(employeeId, businessProfileId, { role, permissions } = {}, { actor } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        if (!role || typeof role !== 'string') throw refuse(400, 'ROLE_REQUIRED', 'Choose what they will do.');
        assertAssignableRole(role);
        requireActor(actor, 'Bringing this person back');
        if (permissions !== undefined && permissions !== null && !Array.isArray(permissions)) throw new Error('Permissions must be an array.');
        const granted = normalizePermissions(permissions || ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.STAFF);
        if (granted.includes('*')) throw new Error("Wildcard ('*') is reserved for business owners and admins — it cannot be granted to an employee. Refusing.");
        const unknown = granted.filter((p) => !ALL_PERMISSION_KEYS.includes(p));
        if (unknown.length > 0) throw new Error(`Unknown permission key(s): ${unknown.join(', ')}. Grants must use the canonical catalog.`);
        assertWithinCeiling(granted, actor, 'Bringing this person back');

        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true, userId: true, permissions: true, status: true },
        });
        if (!existing) throw new Error('Employee not found.');
        if (existing.status !== 'TERMINATED') throw refuse(409, 'STILL_HERE', 'This person is already on your team.');
        // Whom they may bring back: somebody they could have managed.
        assertMayManage(existing, actor, 'Bringing this person back');

        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data: { status: 'ACTIVE', terminationDate: null, role, permissions: granted, pinCode: null },
            omit: employeeOmit(actor.permissions),
            include: { user: { select: { id: true, username: true, displayName: true, email: true } } },
        });
    }

    // ── Permission Management ──────────────────────────────────────────────
    // ── r26/P0-B — DEDICATED ROLE AUTHORITY (authority-bearing mutations) ──
    // A role change reseeds the target's permission set from the role
    // template, so it is a permission mutation and lives behind the same
    // canonical authority as permission changes (employees.permissions).
    // Invariants:
    //   • fail closed without an authenticated actor context;
    //   • the actor must hold the role-change authority themselves;
    //   • the resulting template must sit inside the actor's delegation
    //     ceiling (a Manager cannot promote anyone to a role granting
    //     authority the Manager lacks);
    //   • OWNER is never assignable (assertAssignableRole);
    //   • tenant-scoped; a failed change leaves role AND permissions
    //     untouched (all validation happens before the single atomic write).
    async updateRole(employeeId, businessProfileId, role, { actor } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        if (!role || typeof role !== 'string') throw new Error('A target role is required.');

        // r26/P0-2: OWNER is unreachable through any role-change path.
        assertAssignableRole(role);

        // Fail closed: the authority path must prove who is acting.
        requireActor(actor, 'Role change');

        // The actor must themselves hold the role-change authority.
        const actorPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
        const actorIsUnlimited = actorPerms.includes('*');
        if (!actorIsUnlimited && !normalizePermissions(actorPerms).includes(ROLE_CHANGE_AUTHORITY)) {
            throw new Error(`Role changes require the "${ROLE_CHANGE_AUTHORITY}" authority. Refusing.`);
        }

        // The resulting authority (role template) must sit within the
        // actor's own ceiling — promotion beyond the actor is impossible.
        const resultingPermissions = normalizePermissions(ROLE_PERMISSIONS[role] || ROLE_PERMISSIONS.STAFF);
        if (resultingPermissions.includes('*')) {
            throw new Error("Wildcard ('*') is reserved for business owners and admins — a role template may not grant it.");
        }
        assertWithinCeiling(resultingPermissions, actor, 'Role change');

        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true, userId: true, permissions: true, status: true },
        });
        if (!existing) throw new Error('Employee not found.');
        refuseIfLeft(existing);
        // Whose role: only someone the actor may manage (never themselves,
        // never someone holding a right the actor lacks), as for editing,
        // suspending or terminating. Without it a manager could reseed a
        // superior's rights down to a template, or change their own role.
        assertMayManage(existing, actor, 'Changing this employee\'s role');

        // Single atomic write: exactly the intended role + reseeded set.
        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data: { role, permissions: resultingPermissions },
            omit: employeeOmit(actor.permissions),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true } },
            },
        });
    }

    // ── r26/P0-4 — DEDICATED PERMISSION AUTHORITY (with delegation ceiling) ──
    //
    // Actor semantics (passed by the route from the server-resolved context —
    // never from the request body):
    //   • actor.id            — the authenticated user performing the grant
    //   • actor.permissions   — the actor's EFFECTIVE permission set
    //                            (['*'] for owners/admins)
    //
    // Ceiling invariants:
    //   • owner/admin (['*']) may administer the full authorized catalog
    //     (wildcard allowed);
    //   • any other actor may grant ONLY permissions they themselves hold —
    //     a subset check, so a Manager can never mint authority outside their
    //     own effective ceiling, can never grant '*', and can never elevate
    //     themselves or anyone else beyond it;
    //   • every grant must be a known catalog key (unknown strings are
    //     rejected, not stored as inert noise).
    async updatePermissions(employeeId, businessProfileId, permissions, { actor } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        if (!Array.isArray(permissions)) throw new Error('Permissions must be an array.');

        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true, userId: true, permissions: true, status: true },
        });
        if (!existing) throw new Error('Employee not found.');
        refuseIfLeft(existing);
        // The target's CURRENT grants (authoritative stored set, normalized).
        const currentSet = new Set(normalizePermissions(existing.permissions || []));

        const normalized = normalizePermissions(permissions);

        // A target employee row may never hold wildcard authority.
        if (normalized.includes('*')) {
            throw new Error("Wildcard ('*') is reserved for business owners and admins — it cannot be granted to an employee. Refusing.");
        }
        // Grants must speak the canonical vocabulary.
        const unknown = normalized.filter((p) => !ALL_PERMISSION_KEYS.includes(p));
        if (unknown.length > 0) {
            throw new Error(`Unknown permission key(s): ${unknown.join(', ')}. Grants must use the canonical catalog.`);
        }

        if (actor && actor.id != null) {
            const actorPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
            const actorIsUnlimited = actorPerms.includes('*');
            if (!actorIsUnlimited) {
                // Whose rights: only someone the actor may manage, as for
                // editing (assertMayManage): never someone who holds a right
                // the actor lacks, whose grants they could otherwise strip.
                // Their own record stays theirs to narrow (below).
                if (existing.userId !== actor.id) {
                    assertMayManage(existing, actor, 'Changing this employee\'s permissions');
                }
                // Delegation ceiling: NEW grants must be permissions the actor
                // holds. PRESERVING a permission the target already holds is
                // allowed (the actor may keep or drop an existing grant, but
                // cannot mint one) — so a ceiling-limited manager touching a
                // heavily-granted employee cannot silently destroy grants
                // made above their ceiling.
                const ceiling = new Set(normalizePermissions(actorPerms));
                const additions = normalized.filter((p) => !currentSet.has(p));
                const beyond = additions.filter((p) => !ceiling.has(p));
                if (beyond.length > 0) {
                    throw new Error(`Delegation ceiling exceeded: you cannot grant permission(s) you do not hold (${beyond.join(', ')}).`);
                }
                // Self-service narrowing is allowed; self-elevation is
                // impossible by the additions check above. Editing your own
                // row cannot create authority outside your own ceiling.
                if (existing.userId === actor.id) {
                    if (additions.length > 0) {
                        throw new Error('You cannot add permissions to your own employee record. Refusing self-elevation.');
                    }
                }
            }
        } else {
            // No actor context: fail closed. The authority path must prove who
            // is granting.
            throw new Error('Permission updates require the authenticated actor context. Refusing.');
        }

        // Store the normalized dotted-key set: the stored set IS the effective
        // set (revocation is real — see resolvePermissions).
        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data: { permissions: normalized },
            omit: employeeOmit(actor.permissions),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true } },
            },
        });
    }

    // ── r26/P0-3 — DEDICATED STATUS AUTHORITY (employees.terminate) ────────
    // ACTIVE <-> SUSPENDED transitions live behind the termination authority;
    // TERMINATED itself goes through terminateEmployee (the DELETE route).
    // This is the ONLY path (besides termination) that may write `status`.
    async updateStatus(employeeId, businessProfileId, status, { actor = null } = {}) {
        if (!businessProfileId) throw new Error('Business context required.');
        if (status !== 'ACTIVE' && status !== 'SUSPENDED') {
            throw new Error('Status must be ACTIVE or SUSPENDED (termination uses the dedicated terminate authority).');
        }
        const existing = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true, userId: true, permissions: true, status: true },
        });
        if (!existing) throw new Error('Employee not found.');
        refuseIfLeft(existing);
        if (actor) assertMayManage(existing, actor, status === 'SUSPENDED' ? 'Suspending this employee' : 'Reactivating this employee');
        return this.prisma.businessEmployee.update({
            where: { id: existing.id },
            data: { status },
            omit: answerOmit(actor),
            include: { user: { select: { id: true, username: true, displayName: true, email: true } } },
        });
    }

    // ── Check Permission ───────────────────────────────────────────────────
    hasPermission(employee, permission) {
        if (!employee || !Array.isArray(employee.permissions)) return false;
        if (employee.permissions.includes('*')) return true;
        // Module 01: also honor legacy snake_case grants stored on the row.
        return normalizePermissions(employee.permissions).includes(permission);
    }

    // ── Get Employees by Role ──────────────────────────────────────────────
    async getEmployeesByRole(businessProfileId, role, { viewerPermissions = [] } = {}) {
        return this.prisma.businessEmployee.findMany({
            where: { businessProfileId, role, status: 'ACTIVE' },
            omit: employeeOmit(viewerPermissions),
            include: {
                user: { select: { id: true, username: true, displayName: true, email: true } },
            },
        });
    }

    // ── Get Employee Stats ─────────────────────────────────────────────────
    async getEmployeeStats(employeeId, businessProfileId) {
        if (!businessProfileId) throw new Error('Business context required.');
        const employee = await this.prisma.businessEmployee.findFirst({
            where: { id: employeeId, businessProfileId },
            select: { id: true },
        });
        if (!employee) throw new Error('Employee not found.');

        const [shifts, feedbacks, payroll] = await Promise.all([
            this.prisma.shift.count({ where: { employeeId: employee.id, businessProfileId } }),
            this.prisma.employeeFeedback.findMany({
                where: { receiverEmployeeId: employee.id, businessProfileId },
                select: { rating: true, tags: true },
            }),
            this.prisma.payrollRecord.findMany({
                where: { employeeId: employee.id, businessProfileId },
                select: { grossAmount: true, netAmount: true, period: true, status: true },
                orderBy: { period: 'desc' },
                take: 12,
            }),
        ]);

        const avgRating = feedbacks.length > 0
            ? feedbacks.reduce((sum, f) => sum + f.rating, 0) / feedbacks.length
            : null; // nobody has rated them yet

        const totalEarned = payroll.reduce((sum, p) => sum + parseFloat(p.netAmount), 0);

        // Tag frequency
        const tagCounts = {};
        feedbacks.forEach(f => {
            f.tags.forEach(tag => {
                tagCounts[tag] = (tagCounts[tag] || 0) + 1;
            });
        });

        return {
            totalShifts: shifts,
            avgRating: avgRating === null ? null : Math.round(avgRating * 100) / 100,
            feedbackCount: feedbacks.length,
            totalEarned,
            recentPayroll: payroll,
            topTags: Object.entries(tagCounts)
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([tag, count]) => ({ tag, count })),
        };
    }

    // ── EWA: Earned Wage Access ────────────────────────────────────────────
    // Keep the legacy service method as a compatibility boundary for worker
    // callers, but route every money mutation through the canonical EWA engine.
    async requestEWA(employeeId, amount, idempotencyKey) {
        const result = await new EwaService(this.prisma).requestWithdrawal({
            employeeId,
            amount,
            destination: 'AZAMAN_BALANCE',
            idempotencyKey,
        });

        // Preserve the legacy response fields consumed by the worker endpoint
        // while exposing the canonical fee/net fields as well.
        return {
            ...result,
            withdrawn: result.grossAmount,
            remainingEwa: result.remainingWithdrawable,
        };
    }

    // ── Update Accrued Wages (called after clock-out or by a worker) ───────
    async updateAccruedWages(employeeId, hoursWorked) {
        const employee = await this.prisma.businessEmployee.findUnique({
            where: { id: employeeId },
        });
        if (!employee) throw new Error('Employee not found.');

        let accrued = 0;
        if (employee.payrollType === 'HOURLY' && employee.hourlyRate) {
            accrued = hoursWorked * parseFloat(employee.hourlyRate);
        } else if (employee.payrollType === 'SALARY' && employee.salaryAmount) {
            // Pro-rate monthly salary by hours worked (assuming 160 hours/month)
            const hourlyEquivalent = parseFloat(employee.salaryAmount) / 160;
            accrued = hoursWorked * hourlyEquivalent;
        }

        await this.prisma.businessEmployee.update({
            where: { id: employeeId },
            data: {
                accruedWages: { increment: accrued },
                totalHours: { increment: hoursWorked },
            },
        });

        return accrued;
    }

    // ── Get Employee Dashboard Data (for worker sub-portal) ────────────────
    async getWorkerDashboard(userId, { requestedBusinessId = null } = {}) {
        const employee = await findActiveEmployment(this.prisma, userId, {
            requestedBusinessId,
            omit: OWN_EMPLOYEE_OMIT,
            include: {
                businessProfile: {
                    select: { id: true, businessName: true, isTesting: true, category: true, logoUrl: true },
                },
            },
        });
        if (!employee) return null;

        // Get next shift
        const now = new Date();
        const nextShift = await this.prisma.shift.findFirst({
            where: {
                employeeId: employee.id,
                startTime: { gte: now },
                status: 'SCHEDULED',
            },
            orderBy: { startTime: 'asc' },
        });

        // Get current shift (both on-time and late starts are still active)
        const currentShift = await this.prisma.shift.findFirst({
            where: {
                employeeId: employee.id,
                status: { in: ['CLOCKED_IN', 'LATE'] },
            },
        });

        // Get team members on duty now; LATE is an active attendance state too.
        const teamOnDuty = await this.prisma.shift.findMany({
            where: {
                businessProfileId: employee.businessProfileId,
                status: { in: ['CLOCKED_IN', 'LATE'] },
            },
            include: {
                employee: {
                    include: {
                        user: { select: { username: true, displayName: true, email: true } },
                    },
                },
            },
        });

        // Get upcoming team (next shift after current)
        const upcomingTeam = await this.prisma.shift.findFirst({
            where: {
                businessProfileId: employee.businessProfileId,
                startTime: { gte: now },
                status: 'SCHEDULED',
                employee: { status: { not: 'TERMINATED' } },
            },
            orderBy: { startTime: 'asc' },
            include: {
                employee: {
                    include: {
                        user: { select: { username: true, displayName: true, email: true } },
                    },
                },
            },
        });

        // Salary countdown and what may be drawn early. Pay agreed in cedis is
        // counted in cedis (currency GHS); older pay is as it was (null).
        const earnings = await earningsOf(this.prisma, employee);
        const salaryInfo = {
            ...(earnings.currency === 'GHS'
                ? this._calculateSalaryCountdown({
                    ...employee, salaryAmount: employee.salaryAmountGhs, hourlyRate: employee.hourlyRateGhs,
                    accruedWages: earnings.accruedWages, withdrawnEarly: earnings.withdrawnEarly,
                })
                : this._calculateSalaryCountdown(employee)),
            currency: earnings.currency,
            pay: earnings.pay,
        };

        // Recent feedback
        const recentFeedback = await this.prisma.employeeFeedback.findMany({
            where: { receiverEmployeeId: employee.id },
            orderBy: { createdAt: 'desc' },
            take: 3,
            include: {
                giverEmployee: { select: EMPLOYEE_PEER_SELECT },
            },
        });

        return {
            employee,
            nextShift,
            currentShift,
            teamOnDuty: teamOnDuty.map(s => ({
                                name: personName(s.employee.user),
                role: s.employee.role,
                shiftLabel: s.shiftLabel,
            })),
            upcomingTeam: upcomingTeam ? {
                name: personName(upcomingTeam.employee.user),
                role: upcomingTeam?.employee?.role,
                startTime: upcomingTeam.startTime,
            } : null,
            salaryInfo,
            ewaAvailable: earnings.ewaAvailable,
            recentFeedback: recentFeedback.map(withoutHiddenGiver),
        };
    }

    // ── Helper: Calculate Salary Countdown ─────────────────────────────────
    _calculateSalaryCountdown(employee) {
        const now = new Date();
        const accrued = parseFloat(employee.accruedWages);
        const withdrawn = parseFloat(employee.withdrawnEarly);
        // Not known when part was taken early in USDC and the pay is in cedis.
        const netAccrued = employee.withdrawnEarly === null ? null : accrued - withdrawn;
        const cents = (value) => (value === null ? null : Math.round(value * 100) / 100);

        if (employee.payrollType === 'SALARY' && employee.salaryAmount) {
            // Monthly salary — countdown to end of month
            const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
            const daysUntilPayday = Math.ceil((endOfMonth - now) / (1000 * 60 * 60 * 24));
            const monthlySalary = parseFloat(employee.salaryAmount);
            // Pro-rate accrual based on day of month
            const dayOfMonth = now.getDate();
            const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
            const expectedAccrued = (monthlySalary / daysInMonth) * dayOfMonth;

            return {
                type: 'SALARY',
                monthlySalary,
                expectedAccrued: Math.round(expectedAccrued * 100) / 100,
                netAccrued: cents(netAccrued),
                daysUntilPayday,
                payday: endOfMonth,
            };
        } else if (employee.payrollType === 'HOURLY' && employee.hourlyRate) {
            return {
                type: 'HOURLY',
                hourlyRate: parseFloat(employee.hourlyRate),
                totalHours: parseFloat(employee.totalHours),
                netAccrued: cents(netAccrued),
            };
        }

        return { type: 'NONE', netAccrued: 0 };
    }
}

module.exports = { EmployeeService, ROLE_PERMISSIONS, assertMayManage, refuse };
