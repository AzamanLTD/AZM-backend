// services/businessOS/people.js
// =============================================================================
// Acts on one person of a business: add, edit, role, rights, pause, resume,
// remove, bring back, kiosk PIN.
//
// Who may do what to whom is decided in employeeService. Here every act is one
// transaction with the person's row locked: the change, what must stop with it
// (endAccess) and the record of who did it are saved together or not at all.
// The live connections and the notices follow after the commit. The same act
// twice changes nothing the second time: no second record, no second notice.
//
// `act` in every function: { businessProfileId, actor: { id, name, permissions,
// adminScoped }, ip }, made from the session (actOf), never from a body.
// =============================================================================
'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { audit } = require('../../utils/audit');
const kioskPinGuard = require('../../utils/kioskPinGuard');
const { normalizePermissions } = require('../../config/permissionTemplates');
const { EmployeeService, assertMayManage, refuse } = require('./employeeService');
const { EMPLOYEE_PAY_FIELDS, NAME_SELECT, nameOf, holdsPayRight } = require('./employeeFields');
const { endAccess, takeBackPlannedShifts, afterCommit, effectOf, lostRights } = require('./endAccess');
const notices = require('./workNotices');

const REASON_MAX = 200;
const TX = { maxWait: 10_000, timeout: 20_000 };

/** Who acts, and where: from the session and the right the route checked. */
const actOf = (req) => ({
    businessProfileId: req.businessProfileId,
    actor: {
        id: req.user.id,
        name: req.user.username || null,
        permissions: req.resolvedPermissions || [],
        adminScoped: Boolean(req.adminBusinessScope && req.adminBusinessScope.businessProfileId === req.businessProfileId),
    },
    ip: req.ip || null,
});

function reasonOf(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw refuse(400, 'INVALID_REASON', 'The reason must be text.');
    const text = value.trim();
    if (text.length > REASON_MAX) throw refuse(400, 'INVALID_REASON', `Keep the reason under ${REASON_MAX} characters.`);
    return text || null;
}

/**
 * A mark for one person's role and rights. A page sends back the one it read;
 * when somebody else saved in between, the marks differ and nothing is saved.
 */
function rightsVersion(row) {
    const rights = normalizePermissions(row.permissions || []).sort();
    return crypto.createHash('sha256').update(JSON.stringify([row.role, rights])).digest('hex').slice(0, 16);
}
const withVersion = (row) => (row && Array.isArray(row.permissions) ? { ...row, rightsVersion: rightsVersion(row) } : row);

function refuseIfOutdated(row, version) {
    if (version === undefined || version === null) return;
    if (version !== rightsVersion(row)) {
        throw refuse(409, 'RIGHTS_CHANGED', 'Somebody else just changed what this person can do. Look again, then save.');
    }
}

/** Runs `work(tx, person, record)` with the person's row locked. */
function withPerson(prisma, act, employeeId, work) {
    return prisma.$transaction(async (tx) => {
        const held = typeof employeeId === 'string'
            ? await tx.$queryRaw`SELECT id FROM "BusinessEmployee" WHERE id = ${employeeId} AND "businessProfileId" = ${act.businessProfileId} FOR UPDATE`
            : [];
        if (held.length !== 1) throw refuse(404, 'PERSON_NOT_FOUND', 'That person is not on your team.');
        const person = await tx.businessEmployee.findUnique({ where: { id: employeeId }, include: { user: { select: NAME_SELECT } } });
        return work(tx, person, recorder(tx, act, person));
    }, TX);
}

const recorder = (tx, { businessProfileId, actor, ip }, person) => (action, metadata) => audit(tx, {
    actorId: actor.id,
    actorName: actor.name,
    action,
    targetType: 'Employee',
    targetId: person.id,
    metadata: { ...metadata, name: nameOf(person.user), businessProfileId, _bizAudit: true },
    ipAddress: ip,
}, { throwOnError: true });

const stoppedWith = (ended) => ({
    openShifts: ended.openShifts, closedShift: ended.closedShift, endedPairings: ended.endedPairings.length,
    closedSwaps: ended.closedSwaps, closedTimeOff: ended.closedTimeOff,
});

const settle = (app, act, person, ended) => afterCommit(app, {
    userId: person.userId, businessProfileId: act.businessProfileId, endedPairings: ended?.endedPairings,
});

// ── Add ─────────────────────────────────────────────────────────────────────

const samePay = (value) => (value === null || value === undefined ? null : String(value));
const EDITED = ['title', 'department', 'notes', 'emergencyContact', 'paymentPreference'];
const PAY = EMPLOYEE_PAY_FIELDS.filter((f) => !['accruedWages', 'withdrawnEarly', 'paymentPreference'].includes(f));
const payOf = (row) => Object.fromEntries(PAY.map((f) => [f, typeof row[f] === 'boolean' ? row[f] : samePay(row[f])]));

async function add(app, act, body) {
    const prisma = app.get('prisma');
    let employee;
    try {
        employee = await prisma.$transaction(async (tx) => {
            const made = await new EmployeeService(tx).addEmployee({ ...body, businessProfileId: act.businessProfileId }, { actor: act.actor });
            const person = await tx.businessEmployee.findUnique({ where: { id: made.id }, include: { user: { select: NAME_SELECT } } });
            const pay = payOf(person);
            await recorder(tx, act, person)('EMPLOYEE_CREATED', {
                role: person.role, after: { role: person.role, permissions: person.permissions, title: person.title, department: person.department }, pay: { before: null, after: pay },
            });
            return made;
        }, TX);
    } catch (err) {
        // Two people adding the same person at once: one of them did.
        if (err.code === 'P2002') throw refuse(409, 'ALREADY_ON_TEAM', 'This person is already on your team.');
        throw err;
    }
    await notices.personNotice(app, { kind: 'ADDED', employee, businessProfileId: act.businessProfileId, by: act.actor.id });
    return withVersion(employee);
}

// ── Edit ────────────────────────────────────────────────────────────────────

async function edit(app, act, employeeId, updates) {
    return withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        const employee = await new EmployeeService(tx).updateEmployee(person.id, act.businessProfileId, updates, { actor: act.actor });
        const now = await tx.businessEmployee.findUnique({ where: { id: person.id } });
        const changed = (fields, read) => {
            const keys = fields.filter((f) => JSON.stringify(read(person)[f] ?? null) !== JSON.stringify(read(now)[f] ?? null));
            const pick = (row) => Object.fromEntries(keys.map((f) => [f, read(row)[f] ?? null]));
            return keys.length ? { before: pick(person), after: pick(now) } : null;
        };
        const facts = changed(EDITED, (row) => row);
        const pay = changed(PAY, payOf);
        if (facts || pay) await record('EMPLOYEE_UPDATED', { ...(facts || {}), ...(pay ? { pay } : {}) });
        return withVersion(employee);
    });
}

// ── Role and rights ─────────────────────────────────────────────────────────

async function changeRights(app, act, employeeId, { action, version, told }, change) {
    const out = await withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        refuseIfOutdated(person, version);
        const employee = await change(new EmployeeService(tx), person);
        const before = { role: person.role, permissions: normalizePermissions(person.permissions) };
        const after = { role: employee.role, permissions: employee.permissions };
        if (rightsVersion(before) === rightsVersion(after)) return { employee, person, changed: false };
        const ended = await endAccess(tx, {
            employee: person, businessProfileId: act.businessProfileId, act: 'RIGHTS',
            lost: lostRights(before.permissions, after.permissions), byUserId: act.actor.id,
        });
        await record(action, { role: after.role, permissions: after.permissions, before, after });
        return { employee, person, ended, changed: true };
    });
    if (out.changed) {
        await settle(app, act, out.person, out.ended);
        if (told && out.person.role !== out.employee.role) {
            await notices.personNotice(app, { kind: 'ROLE', employee: out.employee, businessProfileId: act.businessProfileId, by: act.actor.id });
        }
    }
    return withVersion(out.employee);
}

const changeRole = (app, act, employeeId, { role, rightsVersion: version }) => changeRights(
    app, act, employeeId, { action: 'EMPLOYEE_ROLE_CHANGED', version, told: true },
    (service, person) => service.updateRole(person.id, act.businessProfileId, role, { actor: act.actor }),
);

const changePermissions = (app, act, employeeId, { permissions, rightsVersion: version }) => changeRights(
    app, act, employeeId, { action: 'PERMISSION_CHANGED', version },
    (service, person) => service.updatePermissions(person.id, act.businessProfileId, permissions, { actor: act.actor }),
);

// ── Pause, resume, remove, bring back ───────────────────────────────────────

async function changeStatus(app, act, employeeId, { status, reason }) {
    const why = reasonOf(reason);
    const pausing = status === 'SUSPENDED';
    const out = await withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        const employee = await new EmployeeService(tx).updateStatus(person.id, act.businessProfileId, status, { actor: act.actor });
        if (person.status === status) return { employee, person, changed: false };
        const ended = pausing
            ? await endAccess(tx, { employee: person, businessProfileId: act.businessProfileId, act: 'PAUSE', byUserId: act.actor.id })
            : null;
        await record('EMPLOYEE_STATUS_CHANGED', {
            status, before: { status: person.status }, after: { status }, reason: why, ...(ended ? { stopped: stoppedWith(ended) } : {}),
        });
        return { employee, person, ended, changed: true };
    });
    if (out.changed) {
        await settle(app, act, out.person, out.ended);
        await notices.personNotice(app, { kind: pausing ? 'PAUSED' : 'RESUMED', employee: out.employee, businessProfileId: act.businessProfileId, by: act.actor.id });
    }
    return {
        employee: withVersion(out.employee),
        ...(pausing ? { closedShift: Boolean(out.ended?.closedShift), endedPhones: out.ended ? phones(out.ended) : 0 } : {}),
    };
}
const phones = (ended) => ended.endedPairings.filter((p) => p.staffUserId !== null).length;

async function remove(app, act, employeeId, { reason } = {}) {
    const why = reasonOf(reason);
    const { businessProfileId, actor } = act;
    const out = await withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        if (person.status === 'TERMINATED') {
            assertMayManage(person, actor, 'Removing this person');
            return { person, changed: false };
        }
        await new EmployeeService(tx).removeEmployee(person.id, businessProfileId, why, { actor });
        const ended = await endAccess(tx, { employee: person, businessProfileId, act: 'REMOVE', byUserId: actor.id });
        await record('EMPLOYEE_TERMINATED', {
            before: { status: person.status, role: person.role }, after: { status: 'TERMINATED' }, reason: why, stopped: stoppedWith(ended),
        });
        return { person, ended, changed: true };
    });
    if (!out.changed) return { openShifts: 0, closedShift: false, endedPhones: 0, closedRequests: 0, alreadyLeft: true };
    await settle(app, act, out.person, out.ended);
    await notices.personNotice(app, { kind: 'REMOVED', employee: out.person, businessProfileId, by: actor.id });
    await notices.afterLeaving(app, { businessProfileId, offers: out.ended.offers, refusedColleagues: out.ended.refusedColleagues, by: actor.id });
    return {
        openShifts: out.ended.openShifts, closedShift: out.ended.closedShift, endedPhones: phones(out.ended),
        closedRequests: out.ended.closedSwaps + out.ended.closedTimeOff, alreadyLeft: false,
    };
}

async function bringBack(app, act, employeeId, { role, permissions, reason } = {}) {
    const why = reasonOf(reason);
    const out = await withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        const employee = await new EmployeeService(tx).returnEmployee(person.id, act.businessProfileId, { role, permissions }, { actor: act.actor });
        const shiftsBack = await takeBackPlannedShifts(tx, { employee: person, businessProfileId: act.businessProfileId });
        await record('EMPLOYEE_RETURNED', {
            role: employee.role, reason: why, shiftsBack,
            before: { status: person.status, role: person.role, permissions: normalizePermissions(person.permissions), leftOn: person.terminationDate },
            after: { status: employee.status, role: employee.role, permissions: employee.permissions },
        });
        return { person, employee, shiftsBack };
    });
    await settle(app, act, out.person);
    await notices.personNotice(app, { kind: 'RETURNED', employee: out.employee, businessProfileId: act.businessProfileId, by: act.actor.id });
    return { employee: withVersion(out.employee), shiftsBack: out.shiftsBack };
}

/** What pausing or removing would do now. */
async function effect(prisma, act, employeeId, kind) {
    if (kind !== 'pause' && kind !== 'remove') throw refuse(400, 'INVALID_ACT', 'Ask about a pause or a removal.');
    const person = await prisma.businessEmployee.findFirst({
        where: { id: String(employeeId), businessProfileId: act.businessProfileId },
        include: { user: { select: NAME_SELECT } },
    });
    if (!person) throw refuse(404, 'PERSON_NOT_FOUND', 'That person is not on your team.');
    assertMayManage(person, act.actor, kind === 'pause' ? 'Pausing this person' : 'Removing this person');
    const counts = await effectOf(prisma, { employee: person, businessProfileId: act.businessProfileId });
    // A pause keeps planned shifts and waiting requests; a removal ends them.
    return { act: kind, name: nameOf(person.user), status: person.status, keepsShifts: kind === 'pause', ...counts };
}

// ── Kiosk PIN ───────────────────────────────────────────────────────────────

/**
 * Two people with one PIN clocked in as whoever was found first. A PIN in use
 * here is refused without saying whose it is, and after five such answers the
 * person asking has to wait, so the answer cannot be used to find PINs out.
 */
async function setPin(app, act, employeeId, pin) {
    if (typeof pin !== 'string' || !/^\d{4,8}$/.test(pin)) throw refuse(400, 'INVALID_PIN', 'The PIN must be 4 to 8 digits.');
    const guard = `set-pin:${act.actor.id}`;
    kioskPinGuard.assertNotLocked(act.businessProfileId, guard);
    const mine = (person) => person.userId === act.actor.id;
    await withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        if (!mine(person)) assertMayManage(person, act.actor, 'Setting this PIN');
        if (person.status === 'TERMINATED') throw refuse(409, 'PERSON_LEFT', 'This person no longer works here. Bring them back first.');
        // Two PINs set at the same moment are compared one after the other.
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`business_kiosk_pins:${act.businessProfileId}`}))`;
        const others = await tx.businessEmployee.findMany({
            where: { businessProfileId: act.businessProfileId, id: { not: person.id }, status: { not: 'TERMINATED' }, pinCode: { not: null } },
            select: { pinCode: true },
        });
        const used = await Promise.all(others.map((o) => bcrypt.compare(pin, o.pinCode)));
        if (used.includes(true)) {
            kioskPinGuard.recordFailure(act.businessProfileId, guard);
            throw refuse(409, 'PIN_NOT_FREE', 'Choose another PIN. This one cannot be used here.');
        }
        await tx.businessEmployee.update({ where: { id: person.id }, data: { pinCode: await bcrypt.hash(pin, 10) } });
        await record('KIOSK_PIN_SET', { hadOne: person.pinCode !== null });
    });
}

async function removePin(app, act, employeeId) {
    await withPerson(app.get('prisma'), act, employeeId, async (tx, person, record) => {
        if (person.userId !== act.actor.id) assertMayManage(person, act.actor, 'Removing this PIN');
        if (person.pinCode === null) return;
        await tx.businessEmployee.update({ where: { id: person.id }, data: { pinCode: null } });
        await record('KIOSK_PIN_REMOVED', {});
    });
}

/** One line of the record as this viewer may read it: pay only for payroll staff. */
function recordFor(entry, permissions) {
    if (!entry?.metadata || !('pay' in entry.metadata) || holdsPayRight(permissions)) return entry;
    const { pay: _pay, ...metadata } = entry.metadata;
    return { ...entry, metadata: { ...metadata, payHidden: true } };
}

module.exports = {
    recordFor, actOf, add, edit, changeRole, changePermissions, changeStatus, remove, bringBack, effect, setPin, removePin, rightsVersion, withVersion,
};
