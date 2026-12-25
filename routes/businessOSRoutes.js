// 📁 routes/businessOSRoutes.js
// routes/businessOSRoutes.js
// =============================================================================
// Business OS Routes — Employee management, shifts, payroll, EWA, ledger,
// hotel ops, restaurant ops, transit ops, and feedback.
//
// All routes are mounted under /api/business-os/ and require business auth.
// =============================================================================

const logger = require('../src/config/logger');
const { downloadInvoicePdf } = require('../controllers/invoiceController');
const { Prisma } = require('@prisma/client'); // r39 exact-decimal aggregation
const { isTillOrder } = require('../src/lib/tillOrder');
const { newBillNumber } = require('../services/billNumber');
const express = require('express');
const router = express.Router();

// Service classes — instantiated per-request with the shared Prisma client
const { EmployeeService } = require('../services/businessOS/employeeService');
const { ShiftService } = require('../services/businessOS/shiftService');
const { PayrollService } = require('../services/businessOS/payrollService');
const { EwaService } = require('../services/businessOS/ewaService');
const { BusinessLedgerService } = require('../services/businessOS/businessLedgerService');
const { TimeOffService } = require('../services/businessOS/timeOffService');
const { HotelOpsService } = require('../services/businessOS/hotelOpsService');
const { RestaurantOpsService } = require('../services/businessOS/restaurantOpsService');
const { TransitOpsService } = require('../services/businessOS/transitOpsService');
const { EmployeeFeedbackService, withoutHiddenGiver } = require('../services/businessOS/employeeFeedbackService');
const { BusinessGroupService } = require("../services/businessOS/businessGroupService");
const { OWN_EMPLOYEE_OMIT } = require('../services/businessOS/employeeFields');
const { BUSINESS_HEADER, findActiveEmployment, findCurrentEmployment, requestedBusinessIdOf, listWorkplaces } = require('../services/businessSelection');
const { takeCedis, PAY_FIELDS, REPEAT_ENTRY_FIELDS } = require('../services/cediEntry');
const { runWithBusinessRequestContext } = require('../src/lib/businessRequestContext');

// Auth middleware — the existing backend exports { protect, adminOnly }
const { protect } = require('../middleware/authMiddleware');
const { protectActive } = require('../middleware/banGuardMiddleware');
const refuseStickers = require('../middleware/refuseStickers');
const { requirePermission } = require("../middleware/requirePermission");
const webhookDispatcher = require('../services/webhookDispatcher');

// Helper: get the shared PrismaClient from the Express app (adapter-backed)
// The existing server.js creates ONE PrismaClient with PrismaPg adapter and
// sets it via app.set('prisma', prisma). Do NOT create a new PrismaClient here.
function getPrisma(req) {
    return req.app.get('prisma');
}

// Helper: get business profile ID from auth user
// r26/P0-1 — AUTHORITATIVE context resolution for BOTH owners and ordinary
// employees, shared with requirePermission (single implementation). Owner
// resolves to their own business; an ACTIVE employee resolves through their
// BusinessEmployee.businessProfileId; suspended/terminated employees and
// unknown users resolve to NOTHING. Admin impersonation is honored only when
// adminBusinessScope validated it (req.adminBusinessScope is set there ONLY
// for a genuine ADMIN + a real business id).
const { resolveBusinessContext } = require('../middleware/requirePermission');
const { isAdminLookingIn } = require('../services/testingBusiness');
const { testingOwnerId } = require('../services/businessActor');
const { findOwnedBusiness } = require('../services/ownedBusiness');
const userBlocks = require('../services/userBlockService');
const { nextDocumentNumber } = require('../services/businessOS/documentNumberService');
const retailCost = require('../services/retailCostService');
const stockMovements = require('../services/businessOS/stockMovementService');
const stockCounts = require('../services/businessOS/stockCountService');
const stockReservations = require('../services/businessOS/stockReservationService');
const hotelStaff = require('../services/hotelStaffService');
const { audit } = require('../utils/audit');
const { withOwnStars } = require('../services/messageStarService');
const { withReadMarks } = require('../services/privacyChoices');
async function getBusinessProfileId(req) {
    if (!req.user?.id) throw new Error('Authentication required.');
    const prisma = getPrisma(req);
    const context = await resolveBusinessContext(prisma, req.user, {
        adminScoped: Boolean(req.adminBusinessScope),
        adminScopedBusinessId: req.adminBusinessScope?.businessProfileId ?? null,
        // The same business requirePermission checked the right for.
        requestedBusinessId: req.adminBusinessScope ? null : requestedBusinessIdOf(req),
    });
    return context ? context.businessProfileId : null;
}

// Helper: instantiate all services with the request-scoped Prisma client
function getServices(req) {
    const prisma = getPrisma(req);
    return {
        // r34 fix — the returned bundle historically omitted the raw client,
        // so every `svc.prisma.*` consumer in this router (recurring expense
        // templates, promotions, reviews, the audit logger, the escrow list)
        // crashed with "Cannot read properties of undefined" the moment the
        // route was reached. The tenant predicates added in r34 assume this
        // client is exposed; expose it.
        prisma,
        employeeService: new EmployeeService(prisma),
        shiftService: new ShiftService(prisma),
        payrollService: new PayrollService(prisma),
        ewaService: new EwaService(prisma),
        ledgerService: new BusinessLedgerService(prisma),
        timeOffService: new TimeOffService(prisma),
        hotelOpsService: new HotelOpsService(prisma),
        restaurantOpsService: new RestaurantOpsService(prisma),
        transitOpsService: new TransitOpsService(prisma),
        feedbackService: new EmployeeFeedbackService(prisma),
        groupService: new BusinessGroupService(prisma),
    };
}

// Helper: async error wrapper — uses existing backend response envelope
//
// §Issue #330 review Finding 5: typed EWA reconciliation conflicts are
// client-visible CONTRACT states, not generic 400s. The service layer
// attaches a stable `code` (settlementError) to each; these MUST survive
// the API boundary so portal/worker clients can key reconciliation logic
// off the code instead of matching message strings. They are states of
// the request identity conflicting with the durable intent lifecycle, so
// they map to 409 Conflict with a stable envelope:
//   { success: false, code: <exact typed code>, message: <service message> }
// Unrelated error semantics (the reservation P2002 special case, kiosk
// statusCode attachments, and the conservative 400 default) are preserved.
const EWA_TYPED_CONFLICT_CODES = new Set([
    'EWA_UNRESOLVED_INTENT_CONFLICT',
    'EWA_IDEMPOTENCY_CONFLICT',
    'EWA_INTENT_RECONCILIATION_REQUIRED',
]);

function wrap(handler) {
    return async (req, res) => {
        try {
            await handler(req, res);
        } catch (err) {
            logger.error({ err: err }, '[BusinessOS]');
            if (err.code === 'P2002' && err.meta?.target === null) {
                return res.status(409).json({ success: false, message: 'The requested reservation or room interval is no longer available.' });
            }
            if (EWA_TYPED_CONFLICT_CODES.has(err.code)) {
                return res.status(409).json({ success: false, code: err.code, message: err.message });
            }
            // Handlers may attach a specific statusCode (e.g. kiosk 404/409);
            // the default remains a conservative 400.
            // A typed refusal (err.code with err.statusCode) keeps its code.
            res.status(err.statusCode || 400).json({
                success: false,
                ...(err.statusCode && typeof err.code === 'string' ? { code: err.code } : {}),
                message: err.message,
            });
        }
    };
}

// Apply auth + ban guard middleware to all routes
router.use(protect, protectActive);


// ═══════════════════════════════════════════════════════════════════════════
// WORKER SELF-SERVICE (Employee-facing — uses req.user.id, no business profile needed)
// These endpoints power the Worker Sub-Portal in the Flutter app.
// A user tagged as an active employee can access these without owning a business.
// ═══════════════════════════════════════════════════════════════════════════

router.get('/employees/my-workplaces', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const workplaces = await listWorkplaces(getPrisma(req), req.user.id);
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, workplaces });
}));

// GET /api/business-os/employees/me — get current user's employee record
router.get('/employees/me', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
        // The caller's own record, all but the kiosk PIN hash.
        omit: OWN_EMPLOYEE_OMIT,
        include: {
            businessProfile: {
                select: { id: true, businessName: true, category: true, logoUrl: true },
            },
            user: { select: { username: true } },
        },
    });
    if (!employee) return res.json({ success: true, employee: null });
    // r26/P0-6 — the response carries the AUTHORITATIVE permission
    // representation, not the raw stored strings:
    //   • permissions           — the stored set, normalized into dotted-key
    //                              space so legacy snake_case rows read the
    //                              same way the resolver checks them;
    //   • effectivePermissions  — the exact set requirePermission() enforces
    //                              for this user/business (same resolver, so
    //                              the portal's authorization state and the
    //                              backend's can never disagree).
    const { resolvePermissions } = require('../middleware/requirePermission');
    const effectivePermissions = await resolvePermissions(prisma, req.user.id, employee.businessProfileId);
    res.json({
        success: true,
        employee: {
            ...employee,
            permissions: effectivePermissions.includes('*') ? ['*'] : effectivePermissions,
            effectivePermissions,
        },
    });
}));

// GET /api/business-os/employees/my-dashboard — full worker dashboard (aggregated)
router.get('/employees/my-dashboard', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const svc = getServices(req);
    const dashboard = await svc.employeeService.getWorkerDashboard(req.user.id, { requestedBusinessId: requestedBusinessIdOf(req) });
    if (!dashboard) return res.json({ success: true, dashboard: null });
    res.json({ success: true, dashboard });
}));

// GET /api/business-os/employees/my-shifts — get current user's shift schedule
router.get('/employees/my-shifts', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const svc = getServices(req);
    const shifts = await svc.shiftService.getUserSchedule(req.user.id, {
        businessProfileId: requestedBusinessIdOf(req),
        startDate: req.query.startDate,
        endDate: req.query.endDate,
    });
    res.json({ success: true, shifts });
}));

// GET /api/business-os/employees/my-team — get team on duty at the user's business
router.get('/employees/my-team', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    // Find the user's active employment
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) return res.json({ success: true, teamOnDuty: [], upcomingTeam: null });
    const svc = getServices(req);
    const teamOnDuty = await svc.shiftService.getTeamOnDuty(employee.businessProfileId);
    const upcomingTeam = await svc.shiftService.getUpcomingTeam(employee.businessProfileId);
    res.json({ success: true, teamOnDuty, upcomingTeam });
}));

// GET /api/business-os/employees/my-payroll — get current user's payroll records
router.get('/employees/my-payroll', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) return res.json({ success: true, records: [] });
    const svc = getServices(req);
    const records = await svc.payrollService.getPayrollRecords(employee.businessProfileId, {
        employeeId: employee.id,
        period: req.query.period,
    });
    res.json({ success: true, records });
}));

// GET /api/business-os/employees/my-earnings — get EWA summary and history
router.get('/employees/my-earnings', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) return res.json({ success: true, ewaHistory: [], ewaSummary: null });
    const svc = getServices(req);
    const ewaHistory = await svc.ewaService.getEwaHistory(employee.id, employee.businessProfileId);
    const ewaEligible = await svc.ewaService.checkEligibility(employee.id, employee.businessProfileId);
    const accrued = parseFloat(employee.accruedWages);
    const withdrawn = parseFloat(employee.withdrawnEarly);
    res.json({
        success: true,
        ewaHistory,
        ewaEligible,
        ewaAvailable: Math.max(0, accrued * 0.30 - withdrawn),
        accruedWages: accrued,
        withdrawnEarly: withdrawn,
    });
}));

// POST /api/business-os/employees/my-ewa-request — request EWA withdrawal
router.post('/employees/my-ewa-request', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) throw new Error('You are not an active employee.');
    const svc = getServices(req);

    // ECONOMIC IDENTITY (PR #292 follow-up): a withdrawal is a money-minting
    // mutation, so the worker path now REQUIRES a stable client-generated
    // request identity — the repo's Phase H12 `clientRequestId` convention
    // (peer transfers / savings deposits), also accepted via body
    // `idempotencyKey` or the `X-Idempotency-Key` header. The key derives a
    // DB-unique TransactionHistory txHash inside EwaService.requestWithdrawal:
    // an exact retry replays the committed outcome, a same-key-different-amount
    // retry fails closed as EWA_IDEMPOTENCY_CONFLICT, and a concurrent
    // duplicate collides on the unique index. A lost-response retry can never
    // mint a second payout.
    const idempotencyKey = String(
        req.body.clientRequestId
        || req.body.idempotencyKey
        || req.headers['x-idempotency-key']
        || '',
    ).trim();
    if (!idempotencyKey) {
        return res.status(400).json({
            success: false,
            code: 'EWA_IDEMPOTENCY_KEY_REQUIRED',
            message: 'clientRequestId is required for EWA withdrawals (send a stable UUID per withdrawal action).',
        });
    }
    // As an employee of that workplace: under the default context a worker who
    // also owns a business was refused as "Employee not found."
    const result = await asEmployee(req, employee, () => (
        svc.employeeService.requestEWA(employee.id, req.body.amount, idempotencyKey)
    ));
    // The caller's own record, all but the kiosk PIN hash.
    if (result.employee) {
        const { pinCode: _pinCode, ...own } = result.employee;
        result.employee = own;
    }
    res.json({ success: true, ...result });
}));

// GET /api/business-os/employees/my-ewa-intents — worker self-service
// withdrawal intent recovery (issue #330). Same contract as the operator
// route above, scoped to the authenticated employee: the caller can only
// ever see their own intents. Required because the worker path also carries
// a mandatory clientRequestId — a lost device loses that key, and this
// endpoint is how the SAME identity is recovered instead of minted anew.
router.get('/employees/my-ewa-intents', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) throw new Error('You are not an active employee.');
    const svc = getServices(req);
    const intents = await svc.ewaService.getWithdrawalIntents(employee.id, { scope: 'self' });
    res.json({ success: true, intents });
}));

// GET /api/business-os/employees/my-feedback — get feedback received by the current user
router.get('/employees/my-feedback', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) return res.json({ success: true, feedback: [] });
    const svc = getServices(req);
    const feedback = await svc.feedbackService.getFeedbackForEmployee(employee.id, employee.businessProfileId);
    res.json({ success: true, feedback });
}));

// GET /api/business-os/employees/shifts/open — get open shift swaps the user can claim
router.get('/employees/shifts/open', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) return res.json({ success: true, swaps: [] });
    const svc = getServices(req);
    // A swap waiting to be taken is PENDING (ShiftSwapStatus has no OPEN;
    // asking for OPEN made this answer 400) and not yet claimed: a claimed
    // swap stays PENDING until a manager decides, and is not open.
    const swaps = await svc.shiftService.getOpenShiftSwaps({
        businessProfileId: employee.businessProfileId,
        employeeId: employee.id,
        userId: req.user.id,
    });
    res.json({ success: true, swaps });
}));

// GET /api/business-os/employees/my-shift-swaps — the swaps the caller asked for or offered to cover
router.get('/employees/my-shift-swaps', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const svc = getServices(req);
    const swaps = await svc.shiftService.getUserShiftSwaps(req.user.id, requestedBusinessIdOf(req));
    res.json({ success: true, swaps });
}));

// A worker acting on their own shifts acts as an employee of the workplace
// their session resolves to, never as the owner of another business they may
// also have (the request context prefers an owned business).
function asEmployee(req, employee, fn) {
    return runWithBusinessRequestContext({
        userId: req.user.id,
        businessProfileId: employee.businessProfileId,
        isBusinessOwner: false,
        isAdmin: false,
    }, fn);
}

// POST /api/business-os/employees/shifts/:shiftId/clock-in — worker clocks themselves in
router.post('/employees/shifts/:shiftId/clock-in', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    // Verify the shift belongs to this user
    const shift = await prisma.shift.findFirst({
        where: { id: req.params.shiftId },
        include: { employee: true },
    });
    if (!shift) throw new Error('Shift not found.');
    if (shift.employee.userId !== req.user.id) throw new Error('This shift does not belong to you.');
    const svc = getServices(req);
    const updated = await svc.shiftService.clockIn(req.params.shiftId, { oneAtATime: true });
    res.json({ success: true, shift: updated });
}));

// POST /api/business-os/employees/shifts/:shiftId/clock-out — worker clocks themselves out
router.post('/employees/shifts/:shiftId/clock-out', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const shift = await prisma.shift.findFirst({
        where: { id: req.params.shiftId },
        include: { employee: true },
    });
    if (!shift) throw new Error('Shift not found.');
    if (shift.employee.userId !== req.user.id) throw new Error('This shift does not belong to you.');
    const svc = getServices(req);
    const updated = await svc.shiftService.clockOut(req.params.shiftId);
    res.json({ success: true, shift: updated });
}));

// The workplace a clock-in or clock-out names, and the caller's own active job
// there. The app sends it in the body and in x-azaman-business; the two must
// agree, and it is never guessed: hours must not land on another employer.
async function employmentToClock(req) {
    const named = typeof req.body?.workplace === 'string' ? req.body.workplace.trim() : '';
    const header = requestedBusinessIdOf(req);
    const workplace = named || header;
    if (!workplace || workplace.length > 64 || (named && header && named !== header)) {
        throw Object.assign(new Error('Choose the workplace you are clocking in at.'), { statusCode: 400, code: 'WORKPLACE_REQUIRED' });
    }
    const employee = await findActiveEmployment(getPrisma(req), req.user.id, {
        requestedBusinessId: workplace,
        select: { id: true, userId: true, businessProfileId: true },
    });
    if (!employee) {
        throw Object.assign(new Error('Only active staff of this business can clock in here.'), { statusCode: 403, code: 'NOT_STAFF_HERE' });
    }
    return employee;
}

// POST /api/business-os/employees/clock-in — a worker starts without a planned
// shift (owner's decision, 16 Dec 2026). Body { workplace }, header
// Idempotency-Key. serverTime is the time that counts for pay.
router.post('/employees/clock-in', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const employee = await employmentToClock(req);
    const { shift, alreadyOpen = false, planned = false } = await getServices(req).shiftService.clockInUnplanned({
        employee,
        idempotencyKey: String(req.headers['idempotency-key'] || '').trim() || null,
        actorName: req.user.username || null,
        ipAddress: req.ip,
    });
    res.json({ success: true, shift, serverTime: shift.clockInTime, alreadyOpen, planned });
}));

// POST /api/business-os/employees/clock-out — ends the shift the worker has
// open at that workplace, when the app does not hold its id.
router.post('/employees/clock-out', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const employee = await employmentToClock(req);
    const { shiftService } = getServices(req);
    const open = await shiftService.openShiftOf(employee);
    if (!open) throw Object.assign(new Error('You are not clocked in here.'), { statusCode: 404, code: 'NO_OPEN_SHIFT' });
    const updated = await asEmployee(req, employee, () => shiftService.clockOut(open.id));
    res.json({ success: true, shift: updated, serverTime: updated.shift.clockOutTime });
}));

// POST /api/business-os/employees/shifts/:shiftId/request-swap — worker requests shift swap
router.post('/employees/shifts/:shiftId/request-swap', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) throw new Error('You are not an active employee.');
    const svc = getServices(req);
    const swap = await asEmployee(req, employee, () => svc.shiftService.requestShiftSwap({
        businessProfileId: employee.businessProfileId,
        shiftId: req.params.shiftId,
        requestingEmployeeId: employee.id,
        reason: req.body?.reason,
    }));
    res.status(201).json({ success: true, swap });
}));

// POST /api/business-os/employees/time-off — worker requests time off
router.post('/employees/time-off', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    const prisma = getPrisma(req);
    const employee = await findCurrentEmployment(prisma, req, {
    });
    if (!employee) throw new Error('You are not an active employee.');
    const svc = getServices(req);
    const request = await svc.timeOffService.requestTimeOff({
        businessProfileId: employee.businessProfileId,
        employeeId: employee.id,
        type: req.body.type,
        startDate: req.body.startDate,
        endDate: req.body.endDate,
        reason: req.body.reason,
    });
    res.status(201).json({ success: true, request });
}));


// ═══════════════════════════════════════════════════════════════════════════
// EMPLOYEE MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/business-os/employees
router.get('/employees', requirePermission('employees.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { role, status, search } = req.query;
    const employees = await svc.employeeService.listEmployees(bpId, { role, status }, { viewerPermissions: req.resolvedPermissions });
    res.json({ success: true, employees });
}));

// POST /api/business-os/employees
router.post('/employees', requirePermission('employees.create'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { logBusinessAudit } = require('../utils/businessAudit');
    // r26/P0-A — pass the authenticated actor context: the service enforces
    // the creation delegation ceiling against the actor's EFFECTIVE set
    // (server-derived; never req.body).
    const creationActor = { id: req.user.id, permissions: req.resolvedPermissions || [], adminScoped: Boolean(req.adminBusinessScope && req.adminBusinessScope.businessProfileId === bpId) };
    // Pay typed in cedis (salaryGhs, hourlyRateGhs) becomes the stored pay
    // fields first, so the payroll right is checked on it like any pay.
    const { body, entered } = await takeCedis(svc.prisma, req.body, PAY_FIELDS);
    const employee = await svc.employeeService.addEmployee({ ...body, businessProfileId: bpId }, { actor: creationActor });
    await logBusinessAudit(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'EMPLOYEE_CREATED', targetType: 'Employee', targetId: employee.id, metadata: { name: employee.fullName, email: employee.email, role: employee.role }, ipAddress: req.ip });
    res.status(201).json({ success: true, employee, entered });
}));

// GET /api/business-os/employees/:id
router.get('/employees/:id', requirePermission('employees.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const employee = await svc.employeeService.getEmployee(req.params.id, bpId, { viewerPermissions: req.resolvedPermissions });
    res.json({ success: true, employee });
}));

// PATCH /api/business-os/employees/:id
router.patch('/employees/:id', requirePermission('employees.update'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    // The actor decides who may change pay fields (never their own).
    const actor = { id: req.user.id, permissions: req.resolvedPermissions || [] };
    const { body, entered } = await takeCedis(svc.prisma, req.body, PAY_FIELDS);
    const employee = await svc.employeeService.updateEmployee(req.params.id, bpId, body, { actor });
    res.json({ success: true, employee, entered });
}));

// DELETE /api/business-os/employees/:id
router.delete('/employees/:id', requirePermission('employees.terminate'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { logBusinessAudit } = require('../utils/businessAudit');
    // The actor acts only on people within their own rights (never themselves).
    const actor = { id: req.user.id, permissions: req.resolvedPermissions || [] };
    await svc.employeeService.removeEmployee(req.params.id, bpId, undefined, { actor });
    await logBusinessAudit(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'EMPLOYEE_TERMINATED', targetType: 'Employee', targetId: req.params.id, metadata: {}, ipAddress: req.ip });
    res.status(200).json({ success: true });
}));

// PATCH /api/business-os/employees/:id/status — r26/P0-3
// ACTIVE <-> SUSPENDED transitions are authority-bearing state changes, so
// they live behind the TERMINATION authority on a DEDICATED route. They can
// no longer be smuggled through the generic employees.update PATCH (the
// service refuses status there), and TERMINATED itself remains on the
// dedicated DELETE route.
router.patch('/employees/:id/status', requirePermission('employees.terminate'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const actor = { id: req.user.id, permissions: req.resolvedPermissions || [] };
    const employee = await svc.employeeService.updateStatus(req.params.id, bpId, req.body.status, { actor });
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'EMPLOYEE_STATUS_CHANGED', targetType: 'Employee', targetId: req.params.id, metadata: { status: req.body.status }, ipAddress: req.ip });
    res.status(200).json({ success: true, employee });
}));

// PATCH /api/business-os/employees/:id/role — r26/P0-B (follow-up review)
// Role changes are AUTHORITY-BEARING: they reseed the target's permission set
// from the role template. They live behind the permission authority
// (employees.permissions) on a DEDICATED route, with a service-enforced
// delegation ceiling on the resulting template. The generic employees.update
// PATCH refuses `role` outright — a role change can no longer ride an
// ordinary profile update.
router.patch('/employees/:id/role', requirePermission('employees.permissions'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { logBusinessAudit } = require('../utils/businessAudit');
    const roleActor = { id: req.user.id, permissions: req.resolvedPermissions || [] };
    const employee = await svc.employeeService.updateRole(req.params.id, bpId, req.body.role, { actor: roleActor });
    await logBusinessAudit(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'EMPLOYEE_ROLE_CHANGED', targetType: 'Employee', targetId: employee.id, metadata: { role: employee.role }, ipAddress: req.ip });
    res.json({ success: true, employee });
}));

// POST /api/business-os/employees/:id/permissions
router.post('/employees/:id/permissions', requirePermission('employees.permissions'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { logBusinessAudit } = require('../utils/businessAudit');
    // r26/P0-4: the DELEGATION CEILING needs the authenticated actor's
    // effective permissions. requirePermission resolved them for THIS
    // business (owners/admins hold ['*']); the actor context is derived from
    // the server-side resolution — never from the request body.
    const actor = { id: req.user.id, permissions: req.resolvedPermissions || [] };
    const employee = await svc.employeeService.updatePermissions(req.params.id, bpId, req.body.permissions, { actor });
    await logBusinessAudit(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'PERMISSION_CHANGED', targetType: 'Employee', targetId: req.params.id, metadata: { permissions: req.body.permissions }, ipAddress: req.ip });
    res.json({ success: true, employee });
}));

// ═══════════════════════════════════════════════════════════════════════════
// SHIFTS
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/business-os/shifts
router.get('/shifts', requirePermission('shifts.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const shifts = await svc.shiftService.getShifts(bpId, req.query);
    res.json({ success: true, shifts });
}));

// POST /api/business-os/shifts
router.post('/shifts', requirePermission('shifts.create'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const shift = await svc.shiftService.createShift({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, shift });
}));

// POST /api/business-os/shifts/rotation
router.post('/shifts/rotation', requirePermission(['shifts.create', 'shifts.publish']), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const shifts = await svc.shiftService.createShiftRotation({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, shifts });
}));

// PATCH /api/business-os/shifts/:id
router.patch('/shifts/:id', requirePermission('shifts.update'), wrap(async (req, res) => {
    const svc = getServices(req);
    const shift = await svc.shiftService.updateShift(req.params.id, req.body);
    res.json({ success: true, shift });
}));

// DELETE /api/business-os/shifts/:id
router.delete('/shifts/:id', requirePermission('shifts.delete'), wrap(async (req, res) => {
    const svc = getServices(req);
    await svc.shiftService.deleteShift(req.params.id);
    res.status(200).json({ success: true });
}));

// POST /api/business-os/shifts/:id/clock-in
router.post('/shifts/:id/clock-in', requirePermission('shifts.update'), wrap(async (req, res) => {
    const svc = getServices(req);
    const result = await svc.shiftService.clockIn(req.params.id);
    res.json({ success: true, result });
}));

// POST /api/business-os/shifts/:id/clock-out
router.post('/shifts/:id/clock-out', requirePermission('shifts.update'), wrap(async (req, res) => {
    const svc = getServices(req);
    const result = await svc.shiftService.clockOut(req.params.id);
    res.json({ success: true, result });
}));

// POST /api/business-os/shifts/:id/no-show
router.post('/shifts/:id/no-show', requirePermission('shifts.update'), wrap(async (req, res) => {
    const svc = getServices(req);
    const result = await svc.shiftService.markNoShow(req.params.id);
    res.json({ success: true, result });
}));

// GET /api/business-os/shifts/team/on-duty
router.get('/shifts/team/on-duty', requirePermission('shifts.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const team = await svc.shiftService.getTeamOnDuty(bpId);
    res.json({ success: true, team });
}));

// GET /api/business-os/shifts/team/upcoming
router.get('/shifts/team/upcoming', requirePermission('shifts.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const team = await svc.shiftService.getUpcomingTeam(bpId);
    res.json({ success: true, team });
}));

// GET /api/business-os/shifts/my-schedule
router.get('/shifts/my-schedule', wrap(async (req, res) => {
    const svc = getServices(req);
    const requested = requestedBusinessIdOf(req);
    const shifts = await svc.shiftService.getUserSchedule(req.user.id, {
        ...req.query,
        ...(requested ? { businessProfileId: requested } : {}),
    });
    res.json({ success: true, shifts });
}));

// ── Shift Swaps ──
router.post('/shifts/swaps', wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const swap = await svc.shiftService.requestShiftSwap({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, swap });
}));

router.post('/shifts/swaps/:id/claim', wrap(async (req, res) => {
    if (!req.user?.id) return res.status(401).json({ success: false, message: 'Authentication required.' });
    // The claimer is always the caller: an employee id in the body is ignored.
    const employee = await findCurrentEmployment(getPrisma(req), req);
    if (!employee) {
        return res.status(403).json({ success: false, code: 'NOT_ACTIVE_EMPLOYEE', message: 'You are not an active employee at this business.' });
    }
    const svc = getServices(req);
    const swap = await asEmployee(req, employee, () => svc.shiftService.claimShiftSwap({
        swapId: req.params.id,
        claimingEmployeeId: employee.id,
        claimingShiftId: req.body?.claimingShiftId,
        expectedStartTime: req.body?.expectedStartTime,
        expectedEndTime: req.body?.expectedEndTime,
    }));
    res.json({ success: true, swap });
}));

router.post('/shifts/swaps/:id/approve', requirePermission('shifts.approve_swap'), wrap(async (req, res) => {
    const svc = getServices(req);
    const swap = await svc.shiftService.approveShiftSwap(req.params.id, req.body.managerNote);
    res.json({ success: true, swap });
}));

router.post('/shifts/swaps/:id/reject', requirePermission('shifts.approve_swap'), wrap(async (req, res) => {
    const svc = getServices(req);
    const swap = await svc.shiftService.rejectShiftSwap(req.params.id, req.body.managerNote);
    res.json({ success: true, swap });
}));

// Read like the other shift lists (GET /shifts, /shifts/team/*): it had no
// permission check, so anyone at the business could list every swap.
router.get('/shifts/swaps', requirePermission('shifts.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const swaps = await svc.shiftService.getShiftSwaps(bpId, req.query);
    res.json({ success: true, swaps });
}));

// ═══════════════════════════════════════════════════════════════════════════
// TIME OFF
// ═══════════════════════════════════════════════════════════════════════════

router.get('/time-off', requirePermission('shifts.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const requests = await svc.timeOffService.getTimeOffRequests(bpId, req.query, {
        viewer: { userId: req.user.id, permissions: req.resolvedPermissions || [] },
    });
    res.json({ success: true, requests });
}));

// Who a time-off request is for. It had no permission check and took the
// employee from the body, so any member of staff could file leave for any
// colleague. A member of staff files for themselves (their own active staff
// record here); filing for someone else needs the right to decide time off
// (shifts.approve_timeoff, checked by requirePermission, so the owner and a
// full-access admin looking in may too).
const timeOffFor = async (req, res, next) => {
    try {
        const bpId = await getBusinessProfileId(req);
        const own = bpId
            ? await getPrisma(req).businessEmployee.findFirst({
                where: { businessProfileId: bpId, userId: req.user.id, status: 'ACTIVE' },
                select: { id: true },
            })
            : null;
        const named = req.body && req.body.employeeId ? String(req.body.employeeId) : null;
        if (own && (!named || named === own.id)) {
            req.timeOffEmployeeId = own.id;
            return next();
        }
        if (!named) {
            return res.status(403).json({ success: false, code: 'TIME_OFF_NOT_STAFF', message: 'You can request time off only as a member of staff of this business.' });
        }
        return requirePermission('shifts.approve_timeoff')(req, res, () => {
            req.timeOffEmployeeId = named;
            next();
        });
    } catch (err) {
        logger.error({ err }, '[BusinessOS] time-off filer');
        return res.status(500).json({ success: false, message: 'We could not check who this request is for. Try again.' });
    }
};

router.post('/time-off', timeOffFor, wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const request = await svc.timeOffService.requestTimeOff({ ...req.body, employeeId: req.timeOffEmployeeId, businessProfileId: bpId });
    res.status(201).json({ success: true, request });
}));

router.post('/time-off/:id/approve', requirePermission('shifts.approve_timeoff'), wrap(async (req, res) => {
    const svc = getServices(req);
    const request = await svc.timeOffService.approveTimeOff(req.params.id, req.user.id, req.body.managerNote);
    res.json({ success: true, request });
}));

router.post('/time-off/:id/reject', requirePermission('shifts.approve_timeoff'), wrap(async (req, res) => {
    const svc = getServices(req);
    const request = await svc.timeOffService.rejectTimeOff(req.params.id, req.user.id, req.body.managerNote);
    res.json({ success: true, request });
}));

router.get('/time-off/my-requests', wrap(async (req, res) => {
    const svc = getServices(req);
    const requests = await svc.timeOffService.getUserTimeOffRequests(req.user.id, requestedBusinessIdOf(req));
    res.json({ success: true, requests });
}));

// ═══════════════════════════════════════════════════════════════════════════
// PAYROLL
// ═══════════════════════════════════════════════════════════════════════════

router.get('/payroll', requirePermission('payroll.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const records = await svc.payrollService.getPayrollRecords(bpId, req.query);
    res.json({ success: true, records });
}));

router.post('/payroll/process', requirePermission('payroll.process'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { period, employeeId } = req.body;
    if (employeeId) {
        const result = await svc.payrollService.processEmployeePayroll({ businessProfileId: bpId, employeeId, period });
        res.json({ success: true, result });
    } else {
        const results = await svc.payrollService.processAllPayroll(bpId, period);
        res.json({ success: true, results });
    }
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'PAYROLL_PROCESSED', targetType: 'Payroll', targetId: null, metadata: { period }, ipAddress: req.ip });
}));

router.post('/payroll/disburse', requirePermission('payroll.disburse'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const { payrollId, period } = req.body;
    if (payrollId) {
        const result = await svc.payrollService.disbursePayroll(payrollId);
        res.json({ success: true, result });
    } else if (period) {
        const results = await svc.payrollService.disburseAllPayroll(bpId, period);
        res.json({ success: true, results });
    } else {
        res.status(400).json({ success: false, message: 'Either payrollId or period is required.' });
    }
    const { logBusinessAudit: _auditPay } = require('../utils/businessAudit');
    await _auditPay(svc.prisma, { businessProfileId: bpId, actorId: req.user.id, actorName: req.user.username, action: 'PAYROLL_DISBURSED', targetType: 'Payroll', targetId: null, metadata: { payrollId, period }, ipAddress: req.ip });
}));

router.get('/payroll/summary', requirePermission('payroll.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const summary = await svc.payrollService.getPayrollSummary(bpId, req.query.period);
    res.json({ success: true, summary });
}));

// ═══════════════════════════════════════════════════════════════════════════
// EWA (Earned Wage Access)
// ═══════════════════════════════════════════════════════════════════════════

router.get('/ewa/eligibility/:employeeId', requirePermission('ewa.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const eligibility = await svc.ewaService.checkEligibility(req.params.employeeId);
    res.json({ success: true, eligibility });
}));

router.post('/ewa/withdraw', requirePermission('ewa.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    // Same Phase H12 identity convention as the worker path: accept
    // clientRequestId / X-Idempotency-Key and forward as the service's
    // idempotencyKey. Optional here for compatibility with the owner portal;
    // supplying it gives the caller exactly-once semantics.
    const body = { ...req.body };
    if (!body.idempotencyKey) {
        const key = String(body.clientRequestId || req.headers['x-idempotency-key'] || '').trim();
        if (key) body.idempotencyKey = key;
    }
    const result = await svc.ewaService.requestWithdrawal(body);
    res.json({ success: true, result });
}));

router.get('/ewa/history/:employeeId', requirePermission('ewa.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const history = await svc.ewaService.getEwaHistory(req.params.employeeId);
    res.json({ success: true, history });
}));

// GET /api/business-os/ewa/intents/:employeeId — cross-device withdrawal
// intent recovery (issue #330). The server now owns a durable intent
// lifecycle: every keyed attempt is registered BEFORE the economics, so an
// authorized operator on ANOTHER device can discover an unresolved attempt,
// recover its original idempotency key and exact amount, and retry the SAME
// identity (the backend replays the committed withdrawal and cannot pay
// twice). Strictly scoped to the caller's resolved business context — a
// foreign or absent context returns an empty list, never a disclosure.
// Unresolved (PENDING) intents sort first; the response carries status,
// amount, destination, committedTxHash and refusalMessage per intent.
router.get('/ewa/intents/:employeeId', requirePermission('ewa.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const intents = await svc.ewaService.getWithdrawalIntents(req.params.employeeId);
    res.json({ success: true, intents });
}));

router.get('/ewa/summary', requirePermission('ewa.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const summary = await svc.ewaService.getEwaSummary(bpId);
    res.json({ success: true, summary });
}));

// ═══════════════════════════════════════════════════════════════════════════
// BUSINESS LEDGER
// ═══════════════════════════════════════════════════════════════════════════

router.get('/ledger', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const result = await svc.ledgerService.getEntries(bpId, req.query);
    res.json({ success: true, result });
}));

router.post('/ledger', requirePermission('finance.ledger.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const entry = await svc.ledgerService.createEntry({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, entry });
}));

// r35/P2 — the ledger is APPEND-ONLY. "Deleting" an entry now writes an
// exact negating REVERSAL that references the original (the original row is
// never removed or mutated), so P&L/cash-flow history stays honest. The
// legacy response envelope { success: true } is preserved for the portal.
router.delete('/ledger/:id', requirePermission('finance.ledger.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    try {
        await svc.ledgerService.deleteEntry(req.params.id, bpId, req.body?.reason);
    } catch (err) {
        const status = Number.isInteger(err.status) ? err.status : 400;
        return res.status(status).json({ success: false, message: err.message });
    }
    res.status(200).json({ success: true });
}));

router.get('/ledger/profit-loss', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const pl = await svc.ledgerService.getProfitLoss(bpId, req.query);
    res.json({ success: true, pl });
}));

router.get('/ledger/cash-flow', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const cf = await svc.ledgerService.getCashFlow(bpId, req.query);
    res.json({ success: true, cf });
}));

router.get('/ledger/expenses', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const expenses = await svc.ledgerService.getExpenseBreakdown(bpId, req.query);
    res.json({ success: true, expenses });
}));

router.get('/ledger/dashboard', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const stats = await svc.ledgerService.getDashboardStats(bpId);
    res.json({ success: true, stats });
}));

// ═══════════════════════════════════════════════════════════════════════════
// HOTEL OPS
// ═══════════════════════════════════════════════════════════════════════════

router.get('/hotel/rooms', requirePermission('hotel.rooms.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const rooms = await svc.hotelOpsService.getRooms(bpId, req.query);
    res.json({ success: true, rooms });
}));

router.post('/hotel/rooms', requirePermission('hotel.rooms.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const room = await svc.hotelOpsService.createRoom({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, room });
}));

router.patch('/hotel/rooms/:id/status', requirePermission('hotel.rooms.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const room = await svc.hotelOpsService.updateRoomStatus(req.params.id, req.body.status, req.body.notes, bpId);
    res.json({ success: true, room });
}));

router.get('/hotel/room-rack', requirePermission('hotel.rooms.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const date = req.query.date || new Date().toISOString().split('T')[0];
    const rack = await svc.hotelOpsService.getRoomRack(bpId, date);
    res.json({ success: true, rack });
}));

// Housekeeping
router.get('/hotel/housekeeping', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const board = await svc.hotelOpsService.getHousekeepingBoard(bpId);
    res.json({ success: true, board });
}));

router.post('/hotel/housekeeping/:id/assign', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const task = await svc.hotelOpsService.assignHousekeepingTask(req.params.id, req.body.employeeId, bpId);
    res.json({ success: true, task });
}));

router.patch('/hotel/housekeeping/:id/checklist', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const task = await svc.hotelOpsService.updateChecklist(req.params.id, req.body?.itemIndex, req.body?.done, bpId, req.user.id);
    res.json({ success: true, task });
}));

router.post('/hotel/housekeeping/:id/complete', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const task = await hotelStaff.completeTask(svc.prisma, {
        taskId: req.params.id, userId: req.user.id, businessProfileId: bpId, notes: req.body?.notes, photoProofUrl: req.body?.photoProofUrl,
    });
    res.json({ success: true, task });
}));

router.post('/hotel/housekeeping/:id/inspect', requirePermission('hotel.housekeeping.inspect'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const task = await svc.hotelOpsService.inspectCompletedTask(req.params.id, req.body, bpId);
    res.json({ success: true, task });
}));

// Front Desk
router.get('/hotel/front-desk', requirePermission(['hotel.front_desk.manage', 'hotel.guests.view']), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const overview = await svc.hotelOpsService.getFrontDeskOverview(bpId, req.query.date);
    res.json({ success: true, overview });
}));

// ═══════════════════════════════════════════════════════════════════════════
// RESTAURANT OPS
// ═══════════════════════════════════════════════════════════════════════════

// KDS
// ── Hotel: Rate Calendar ──────────────────────────────────────────────────────
router.get('/hotel/rate-calendar', requirePermission('hotel.rates.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const days = parseInt(req.query.days) || 14;
    const data = await svc.hotelOpsService.getRateCalendar(bpId, days);
    res.json({ data });
}));

router.post('/hotel/rate-calendar', requirePermission('hotel.rates.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const override = await svc.hotelOpsService.upsertRateOverride(bpId, req.body);
    res.json({ data: override });
}));

router.delete('/hotel/rate-calendar/:id', requirePermission('hotel.rates.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    await svc.hotelOpsService.deleteRateOverride(req.params.id, bpId);
    res.json({ ok: true });
}));

// ── Hotel: Room Block ─────────────────────────────────────────────────────────
router.post('/hotel/rooms/:id/block', requirePermission('hotel.rooms.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const block = await svc.hotelOpsService.blockRoom(req.params.id, req.body, bpId);
    res.json({ data: block });
}));

router.delete('/hotel/rooms/block/:blockId', requirePermission('hotel.rooms.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    await svc.hotelOpsService.deleteRoomBlock(req.params.blockId, bpId);
    res.json({ ok: true });
}));

// ── Hotel: Room Update (full) ─────────────────────────────────────────────────
router.patch('/hotel/rooms/:id', requirePermission('hotel.rooms.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const room = await svc.hotelOpsService.updateRoom(req.params.id, req.body, bpId);
    res.json({ data: room });
}));

// ── Hotel: Bulk Room Creation ─────────────────────────────────────────────────
router.post('/hotel/rooms/bulk', requirePermission('hotel.rooms.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const result = await svc.hotelOpsService.bulkCreateRooms(bpId, req.body);
    res.json({ data: result });
}));

// ── Hotel: Walk-In Booking ────────────────────────────────────────────────────
router.post('/hotel/front-desk/walk-in', requirePermission('hotel.front_desk.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const reservation = await svc.hotelOpsService.createWalkIn(bpId, req.body);
    res.json({ data: reservation });
}));

// ── Hotel: Room Move ──────────────────────────────────────────────────────────
router.post('/hotel/front-desk/:reservationId/move-room', requirePermission('hotel.front_desk.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const result = await svc.hotelOpsService.moveRoom(req.params.reservationId, req.body, bpId);
    res.json({ data: result });
}));

// ── Hotel: Create Housekeeping Task (manual) ──────────────────────────────────
// GET /api/business-os/hotel/housekeeping/templates — list checklist templates
router.get('/hotel/housekeeping/templates', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const templates = await prisma.hotelHousekeepingTemplate.findMany({
        where: { businessProfileId: bpId },
        orderBy: { taskType: 'asc' },
    });

    // Group by taskType: { CHECKOUT_CLEAN: ['item1', ...], DEEP_CLEAN: [...] }
    const grouped = {};
    for (const t of templates) {
        const items = Array.isArray(t.checklistItems) ? t.checklistItems : [];
        if (!grouped[t.taskType]) grouped[t.taskType] = [];
        grouped[t.taskType].push(...items);
    }
    res.json({ success: true, templates: grouped });
}));

// POST /api/business-os/hotel/housekeeping/templates — create or update a template
router.post('/hotel/housekeeping/templates', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { taskType, name, checklistItems } = req.body;
    if (!taskType || !name || !Array.isArray(checklistItems)) {
        return res.status(400).json({ success: false, message: 'taskType, name, and checklistItems[] are required' });
    }

    const template = await prisma.hotelHousekeepingTemplate.upsert({
        where: {
            businessProfileId_taskType_name: { businessProfileId: bpId, taskType, name },
        },
        update: { checklistItems },
        create: { businessProfileId: bpId, taskType, name, checklistItems },
    });
    res.status(201).json({ success: true, template });
}));

router.post('/hotel/housekeeping', requirePermission('hotel.housekeeping.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { roomId, taskType, priority, notes, checklistItems } = req.body;
    // The business is bpId; `businessProfileId` was never declared here, so
    // every create answered 400 "businessProfileId is not defined".
    const room = await prisma.hotelRoom.findFirst({ where: { id: roomId, businessProfileId: bpId }, select: { id: true } });
    if (!room) return res.status(404).json({ success: false, message: 'Room not found' });
    const task = await prisma.hotelHousekeepingTask.create({
        data: {
            businessProfileId: bpId,
            roomId,
            taskType: taskType || 'DAILY_REFRESH',
            priority: priority ? parseInt(priority) : 5,
            description: notes,
            checklistItems: checklistItems || [],
            status: 'PENDING',
        },
    });
    res.json({ data: task });
}));


// The board: kitchen staff, and waiters (who confirm PENDING tickets and take
// READY ones from the pass).
router.get('/restaurant/kds', requirePermission(['restaurant.kitchen.view', 'restaurant.dinein.manage']), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const board = await svc.restaurantOpsService.getKDSBoard(bpId, req.query);
    res.json({ success: true, board });
}));

// A ticket from a dine-in tab sends { dineInTabId, items?: [{ tabItemId,
// quantity?, modifiers?, station? }] }; no items sends every tab line not yet
// in the kitchen. Its refusals carry a code (TAB_NOT_FOUND, TAB_NOT_OPEN,
// TAB_LOCATION_MISMATCH, TAB_TABLE_MISMATCH, TAB_ITEM_NOT_ON_TAB,
// TAB_ITEM_ALREADY_SENT, NOTHING_TO_SEND, INVALID_INPUT).
router.post('/restaurant/kds', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    let order;
    try {
        order = await svc.restaurantOpsService.createKitchenOrder({ ...req.body, businessProfileId: bpId, actorId: req.user.id });
    } catch (err) {
        if (err.code && err.statusCode) {
            return res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });
        }
        throw err;
    }
    res.status(201).json({ success: true, order });
}));

router.patch('/restaurant/kds/:id/status', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const order = await svc.restaurantOpsService.updateOrderStatus(req.params.id, req.body.status, bpId);
    res.json({ success: true, order });
}));

// Bump (advance to next status): NEW → PREPARING → READY → SERVED.
// r32: the pre-read is tenant-scoped — a foreign order id is answered
// "not found" without ever leaking its state.
router.post('/restaurant/kds/:id/bump', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const updated = await svc.restaurantOpsService.bumpOrderStatus(req.params.id, bpId);
    res.json({ success: true, order: updated });
}));

// r32: canonical item identifier is `itemId` (a KitchenOrderItem row id) —
// the contract the live Business Portal already speaks.
router.patch('/restaurant/kds/:id/item-status', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const order = await svc.restaurantOpsService.updateItemStatus(req.params.id, req.body.itemId, req.body.status, bpId);
    res.json({ success: true, order });
}));

// r32: canonical chef identifier is `employeeId` (a BusinessEmployee id) —
// matching the KitchenOrder.employeeId column and the service contract.
router.post('/restaurant/kds/:id/assign-chef', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const order = await svc.restaurantOpsService.assignChef(req.params.id, req.body.employeeId, bpId);
    res.json({ success: true, order });
}));

// ── Kitchen routing, the hold, the pass (kitchenRoutingService) ──────────────
// Owner decision 7 Dec 2026: a restaurant sends dishes straight to the kitchen
// (AUTO) or waits for a waiter (CONFIRM), and the pass can hold the kitchen in
// a rush and release the queue. Events: docs/live-events.md.
const kitchenRouting = require('../services/businessOS/kitchenRoutingService');

router.get('/restaurant/kitchen/settings', requirePermission(['restaurant.kitchen.view', 'restaurant.dinein.manage', 'settings.manage']), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const settings = await kitchenRouting.getSettings(getPrisma(req), bpId, { locationId: req.query.locationId });
    res.json({ success: true, settings });
}));

router.put('/restaurant/kitchen/settings', requirePermission('settings.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const settings = await kitchenRouting.setRouting(getPrisma(req), bpId, req.body?.kitchenRouting);
    await audit(getPrisma(req), {
        actorId: req.user.id, actorName: req.user.username || null, action: 'KITCHEN_ROUTING_SET',
        targetType: 'BUSINESS', targetId: bpId, metadata: { kitchenRouting: settings.kitchenRouting }, ipAddress: req.ip,
    });
    res.json({ success: true, settings });
}));

router.post('/restaurant/kitchen/hold', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const result = await kitchenRouting.setHold(getPrisma(req), bpId, {
        on: req.body?.on,
        locationId: req.body?.locationId,
        releaseQueued: req.body?.releaseQueued,
        actorId: req.user.id,
    });
    await audit(getPrisma(req), {
        actorId: req.user.id, actorName: req.user.username || null, action: req.body.on ? 'KITCHEN_HOLD_ON' : 'KITCHEN_HOLD_OFF',
        targetType: 'BUSINESS', targetId: bpId, metadata: { locationId: req.body?.locationId || null, released: result.released.length }, ipAddress: req.ip,
    });
    res.json({ success: true, ...result });
}));

router.post('/restaurant/kitchen/release', requirePermission('restaurant.kitchen.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const result = await kitchenRouting.release(getPrisma(req), bpId, {
        orderIds: req.body?.orderIds,
        locationId: req.body?.locationId,
        actorId: req.user.id,
    });
    res.json({ success: true, ...result });
}));

router.post('/restaurant/kds/confirm-tab', requirePermission(['restaurant.dinein.manage', 'restaurant.kitchen.manage']), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const tabId = req.body?.dineInTabId;
    if (typeof tabId !== 'string' || !tabId) {
        return res.status(400).json({ success: false, code: 'INVALID_INPUT', message: 'dineInTabId is required.' });
    }
    const { tickets } = await kitchenRouting.confirm(getPrisma(req), bpId, { dineInTabId: tabId, actorId: req.user.id });
    res.json({ success: true, confirmed: tickets });
}));

router.post('/restaurant/kds/:id/confirm', requirePermission(['restaurant.dinein.manage', 'restaurant.kitchen.manage']), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const order = await kitchenRouting.confirmOne(getPrisma(req), bpId, req.params.id, req.user.id);
    res.json({ success: true, order });
}));

router.post('/restaurant/kds/:id/decline', requirePermission(['restaurant.dinein.manage', 'restaurant.kitchen.manage']), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const result = await kitchenRouting.decline(getPrisma(req), bpId, req.params.id);
    res.json({ success: true, ...result });
}));

// The pass hands a READY ticket to the floor.
router.post('/restaurant/kds/:id/served', requirePermission(['restaurant.dinein.manage', 'restaurant.kitchen.manage']), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const current = await getPrisma(req).kitchenOrder.findFirst({ where: { id: req.params.id, businessProfileId: bpId }, select: { status: true } });
    if (!current) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Kitchen order not found.' });
    if (current.status !== 'READY' && current.status !== 'SERVED') {
        return res.status(409).json({ success: false, code: 'NOT_READY', message: 'Only a ticket on the pass (ready) can be served.' });
    }
    await svc.restaurantOpsService.updateOrderStatus(req.params.id, 'SERVED', bpId);
    const [order] = await kitchenRouting.loadTickets(getPrisma(req), [req.params.id]);
    res.json({ success: true, order });
}));

// The kitchen has run out: cancel that line and sell the dish out at once.
router.post('/restaurant/kds/:id/items/:itemId/out', requirePermission(['restaurant.kitchen.manage', 'restaurant.menu.manage']), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const result = await kitchenRouting.markItemOut(getPrisma(req), bpId, req.params.id, req.params.itemId);
    res.json({ success: true, ...result });
}));

// A menu section's kitchen station (GRILL, DRINKS, ...); null clears it.
router.patch('/restaurant/sections/:id/station', requirePermission('restaurant.menu.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    const station = kitchenRouting.normalizeStation(req.body?.station ?? null);
    const prisma = getPrisma(req);
    const found = await prisma.catalogSection.findFirst({ where: { id: req.params.id, businessProfileId: bpId }, select: { id: true } });
    if (!found) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Section not found.' });
    const section = await prisma.catalogSection.update({
        where: { id: found.id },
        data: { station },
        select: { id: true, name: true, station: true },
    });
    res.json({ success: true, section });
}));

router.get('/restaurant/kds/stats', requirePermission('restaurant.kitchen.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const stats = await svc.restaurantOpsService.getKDSStats(bpId, req.query);
    res.json({ success: true, stats });
}));

// Tables
router.get('/restaurant/tables', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const tables = await svc.restaurantOpsService.getTableFloor(bpId, req.query);
    res.json({ success: true, tables });
}));

// PATCH /api/business-os/restaurant/tables/:id/status — update table status
// Updates the active DineInTab status on the BusinessTable, or creates one if needed.
router.patch('/restaurant/tables/:id/status', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { status } = req.body;
    const validStatuses = ['OPEN', 'SEATED', 'ORDERED', 'EATING', 'BILLING', 'CLEANING'];
    if (!validStatuses.includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status. Must be one of: ' + validStatuses.join(', ') });
    }

    // Verify table belongs to this business
    const table = await prisma.businessTable.findUnique({
        where: { id: req.params.id },
        include: { location: { select: { businessProfileId: true } } },
    });
    if (!table || table.location.businessProfileId !== bpId) {
        return res.status(404).json({ success: false, message: 'Table not found' });
    }

    // r36/P1 — ONE AUTHORITATIVE TRANSACTION. The legacy read-modify-write
    // (find active tab → update/create) had no transaction and no convergence
    // rule: two concurrent PATCHes both saw "no active tab" and created two
    // tabs on one table, and a racing close could interleave with an update.
    // Now every status change is serialized per table by a row lock on
    // BusinessTable, the active-tab lookup happens INSIDE the transaction,
    // and the partial unique index (one non-CLOSED tab per table) is the
    // database backstop: the losing creator converges on the winner's tab.
    const finalStatus = await prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT "id" FROM "BusinessTable" WHERE "id" = $1 FOR UPDATE', table.id);

        const activeTab = await tx.dineInTab.findFirst({
            where: { tableId: table.id, status: { not: 'CLOSED' } },
            orderBy: { openedAt: 'desc' },
        });

        if (status === 'OPEN') {
            // Going back to OPEN: close any active tab exactly once (idempotent
            // for a racing duplicate — the second close finds no active tab).
            if (activeTab) {
                const closed = await tx.dineInTab.updateMany({
                    where: { id: activeTab.id, status: { not: 'CLOSED' } },
                    data: { status: 'CLOSED', closedAt: new Date() },
                });
                if (closed.count !== 1) throw new Error('Tab close lost the race — retry.');
            }
            return 'OPEN';
        }
        if (activeTab) {
            await tx.dineInTab.update({ where: { id: activeTab.id }, data: { status } });
            return status;
        }
        // No active tab — create one with this status. It belongs to no
        // customer account (it used to borrow a shared "guest-walkin" user,
        // which only worked if that account existed and gave that account every
        // walk-in's tab), is labelled with the table, and is in cedis like every
        // walk-in tab. NOTE: this route stores the TABLE's state (SEATED,
        // ORDERED, ...) in the tab's status, and only an OPEN tab takes lines
        // or a cash close; a tab created here cannot be served until that is
        // separated. Open a serviceable walk-in tab with POST /api/dine-in/tabs.
        try {
            await tx.dineInTab.create({
                data: {
                    businessProfileId: bpId,
                    locationId: table.locationId,
                    tableId: table.id,
                    customerId: null,
                    guestLabel: (String(table.label || '').trim() || 'Walk-in').slice(0, 100),
                    currency: 'GHS',
                    status,
                },
            });
        } catch (e) {
            if (e?.code !== 'P2002') throw e;
            // Lost the create race to a concurrent writer that just opened a
            // tab: converge on THEIR tab instead of forcing a second one.
            const winner = await tx.dineInTab.findFirst({
                where: { tableId: table.id, status: { not: 'CLOSED' } },
                orderBy: { openedAt: 'desc' },
            });
            if (!winner) throw e;
            await tx.dineInTab.update({ where: { id: winner.id }, data: { status } });
        }
        return status;
    });

    res.json({ success: true, tableId: table.id, status: finalStatus });
}));

// Menu Engineering (86'd items)
router.get('/restaurant/86ed-items', requirePermission('restaurant.menu.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const items = await svc.restaurantOpsService.get86edItems(bpId);
    res.json({ success: true, items });
}));

router.post('/restaurant/toggle-86', requirePermission('restaurant.menu.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const product = await svc.restaurantOpsService.toggleItem86({ ...req.body, businessProfileId: bpId });
    res.json({ success: true, product });
}));

// ── Restaurant Waitlist (Module 04) ──────────────────────────────────────────

// GET /api/business-os/restaurant/waitlist — list waitlist entries
router.get('/restaurant/waitlist', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const entries = await prisma.restaurantWaitlistEntry.findMany({
        where: { businessProfileId: bpId, status: req.query.status || 'WAITING' },
        orderBy: { createdAt: 'asc' },
        include: { table: { select: { label: true, id: true } } },
    });
    res.json({ success: true, data: entries });
}));

// r32 audit item E — WAITLIST MUTATION SURFACE. Every mutation resolves the
// entry (and any referenced location/table) against the server-derived
// effective business id; the primary id alone is never sufficient. Foreign
// references are refused, statuses are validated, and removal revokes every
// further use of the entry id in this business.

// POST /api/business-os/restaurant/waitlist — add to waitlist
router.post('/restaurant/waitlist', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { partyName, phone, partySize, quotedWaitMinutes, locationId } = req.body;
    if (!partyName) return res.status(400).json({ success: false, message: 'Party name is required' });
    // The entry may only reference a location of the SAME business.
    if (locationId) {
        const location = await prisma.businessLocation.findFirst({
            where: { id: locationId, businessProfileId: bpId },
            select: { id: true },
        });
        if (!location) return res.status(404).json({ success: false, message: 'Location not found' });
    }
    const entry = await prisma.restaurantWaitlistEntry.create({
        data: { businessProfileId: bpId, partyName, phone, partySize: partySize || 2, quotedWaitMinutes, locationId },
    });
    res.status(201).json({ success: true, data: entry });
}));

// PATCH /api/business-os/restaurant/waitlist/:id — update / notify / seat a waitlist entry
router.patch('/restaurant/waitlist/:id', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { status, tableId } = req.body;
    const WAITLIST_STATUSES = ['WAITING', 'NOTIFIED', 'SEATED', 'LEFT', 'CANCELLED'];
    if (status && !WAITLIST_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid waitlist status' });
    }
    // Seating may only reference a table of the SAME business.
    if (tableId) {
        const table = await prisma.businessTable.findFirst({
            where: { id: tableId, location: { businessProfileId: bpId } },
            select: { id: true },
        });
        if (!table) return res.status(404).json({ success: false, message: 'Table not found' });
    }
    const updateData = {};
    if (status) updateData.status = status;
    if (tableId) updateData.tableId = tableId;
    if (status === 'SEATED') updateData.seatedAt = new Date();
    if (status === 'NOTIFIED') updateData.notifiedAt = new Date();

    // Tenant-scoped mutation: the entry resolves by { id, businessProfileId }.
    const entry = await prisma.restaurantWaitlistEntry.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data: updateData,
    });
    if (!entry.count) return res.status(404).json({ success: false, message: 'Entry not found' });
    res.json({ success: true });
}));

// DELETE /api/business-os/restaurant/waitlist/:id — remove from waitlist
router.delete('/restaurant/waitlist/:id', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    // Tenant-scoped removal. A foreign/unknown id removes nothing and reports
    // the same outcome as a success (existence is not leaked); after removal,
    // every further mutation on this entry id in this business is refused.
    await prisma.restaurantWaitlistEntry.deleteMany({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    res.json({ success: true });
}));

// ── Table QR codes (table QR dine-in) ─────────────────────────────────────────
// The code printed on a table encodes https://azaman.tech/t/<token>; a customer
// who scans it opens or rejoins their tab there when the business has switched
// on selfServiceDineIn (POST /api/dine-in/tables/:token/join). The token is
// random, stored on the table, and issued on the first read here.

// GET /api/business-os/restaurant/tables/:id/qr — { tableId, label, token, url }
router.get('/restaurant/tables/:id/qr', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const tableScan = require('../services/dineInTableScanService');
    const bpId = await getBusinessProfileId(req);
    try {
        const qr = await tableScan.getTableQr(getPrisma(req), { businessProfileId: bpId, tableId: req.params.id });
        return res.json({ success: true, qr });
    } catch (err) {
        if (!err.httpStatus) throw err;
        return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    }
}));

// POST /api/business-os/restaurant/tables/:id/qr/rotate — a new token; the
// code printed before stops working at once. A tab already open at the table
// is not touched.
router.post('/restaurant/tables/:id/qr/rotate', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const tableScan = require('../services/dineInTableScanService');
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    let qr;
    try {
        qr = await tableScan.rotateTableQr(prisma, { businessProfileId: bpId, tableId: req.params.id });
    } catch (err) {
        if (!err.httpStatus) throw err;
        return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
    }
    // Who retired a printed code, and when. The token itself is not logged.
    await audit(prisma, {
        actorId: req.user?.id || null,
        actorName: req.user?.username || null,
        action: 'TABLE_QR_ROTATED',
        targetType: 'BUSINESS_TABLE',
        targetId: qr.tableId,
        metadata: { businessProfileId: bpId, previousTokenRetired: qr.previousTokenRetired },
        ipAddress: req.ip,
    });
    return res.json({ success: true, qr });
}));

// ── Table metadata / floor plan (Module 04) ───────────────────────────────────

// PATCH /api/business-os/restaurant/tables/:id/metadata — update table floor-plan metadata
router.patch('/restaurant/tables/:id/metadata', requirePermission('restaurant.tables.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { metadata } = req.body;
    const table = await prisma.businessTable.findFirst({
        where: { id: req.params.id, location: { businessProfileId: bpId } },
    });
    if (!table) return res.status(404).json({ success: false, message: 'Table not found' });
    const updated = await prisma.businessTable.update({
        where: { id: req.params.id },
        data: { metadata },
    });
    res.json({ success: true, data: updated });
}));

// ── Catalog section reorder (Module 04) ───────────────────────────────────────

// Arranging the catalogue's sections is arranging the menu or the shop's
// shelves: the menu or retail right, not the floor plan's. The old floor-plan
// right is still accepted so nobody who could do it before loses it.
// The rights are written inline on each route (not a shared constant) so the
// route-coverage guards (__tests__/module01-route-coverage.test.js) can read
// them: arranging takes the menu, retail or floor-plan right; featuring a
// shelf takes the menu, retail or storefront right.

// PATCH /api/business-os/restaurant/sections/reorder (the menu) and
// PATCH /api/business-os/catalog/sections/reorder (the shop's shelves):
// { orderedIds }. Every id must be the business's (404 SECTION_NOT_FOUND
// names the others); sections left out follow in their current order; all
// in one transaction.
const arrangeSectionsHandler = wrap(async (req, res) => {
    const out = await require('../services/shopShelvesService').arrangeSections(getPrisma(req), {
        businessProfileId: await getBusinessProfileId(req),
        orderedIds: req.body?.orderedIds,
    });
    if (out.status !== 200) return res.status(out.status).json({ success: false, code: out.code, message: out.message, sectionIds: out.sectionIds });
    return res.json(out.body);
});
router.patch('/restaurant/sections/reorder', requirePermission(['restaurant.menu.manage', 'retail.manage', 'restaurant.tables.manage']), arrangeSectionsHandler);
router.patch('/catalog/sections/reorder', requirePermission(['restaurant.menu.manage', 'retail.manage', 'restaurant.tables.manage']), arrangeSectionsHandler);

// PATCH /api/business-os/catalog/sections/:id/featured { featured } — the
// shop's featured shelf, shown first on the store page. At most one.
router.patch('/catalog/sections/:id/featured', requirePermission(['restaurant.menu.manage', 'retail.manage', 'storefront.manage']), wrap(async (req, res) => {
    const out = await require('../services/shopShelvesService').featureSection(getPrisma(req), {
        businessProfileId: await getBusinessProfileId(req),
        sectionId: req.params.id,
        featured: req.body?.featured,
    });
    if (out.status !== 200) return res.status(out.status).json({ success: false, code: out.code, message: out.message });
    return res.json(out.body);
}));


// ═══════════════════════════════════════════════════════════════════════════
// TRANSIT OPS
// ═══════════════════════════════════════════════════════════════════════════

// Driver Rostering
router.get('/transit/drivers', requirePermission('transit.drivers.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const roster = await svc.transitOpsService.getDriverRoster(bpId, req.query);
    res.json({ success: true, roster });
}));

router.post('/transit/drivers/assign', requirePermission('transit.drivers.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const assignment = await svc.transitOpsService.assignDriver({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, assignment });
}));

router.patch('/transit/drivers/:id/status', requirePermission('transit.drivers.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const assignment = await svc.transitOpsService.updateAssignmentStatus(req.params.id, req.body.status, bpId);
    res.json({ success: true, assignment });
}));

router.get('/transit/drivers/my-schedule', wrap(async (req, res) => {
    const svc = getServices(req);
    const requested = requestedBusinessIdOf(req);
    // A header that is sent but unusable is refused, never read as "no header".
    if (req.headers[BUSINESS_HEADER] !== undefined && !/^[A-Za-z0-9_-]+$/.test(requested || '')) {
        return res.status(400).json({ success: false, code: 'INVALID_BUSINESS', message: 'The selected workplace is not valid.' });
    }
    const schedule = await svc.transitOpsService.getDriverSchedule(req.user.id, req.query, { businessProfileId: requested });
    res.json({ success: true, schedule });
}));

// Fleet Management
router.get('/transit/fleet', requirePermission('transit.fleet.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const fleet = await svc.transitOpsService.getFleetOverview(bpId);
    res.json({ success: true, fleet });
}));

router.put('/transit/vehicles/:id/seat-map', requirePermission('transit.fleet.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const seatMap = await svc.transitOpsService.saveSeatMap(req.params.id, req.body || {}, bpId);
    res.json({ success: true, seatMap });
}));

router.post('/transit/fleet', requirePermission('transit.fleet.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const vehicle = await svc.transitOpsService.createVehicle({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, vehicle });
}));

router.get('/transit/fleet/maintenance', requirePermission('transit.maintenance.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const records = await svc.transitOpsService.getMaintenanceRecords(bpId, req.query);
    res.json({ success: true, records });
}));

router.post('/transit/fleet/maintenance', requirePermission('transit.maintenance.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const record = await svc.transitOpsService.createMaintenanceRecord({ ...req.body, businessProfileId: bpId });
    res.status(201).json({ success: true, record });
}));

require('./repairReceiptRoutes')(router, requirePermission, getBusinessProfileId, getPrisma);
const repairJournal = require('../services/businessOS/repairJournal');
const journalRoute = (write) => wrap(async (req, res) => {
    if (isAdminLookingIn(req)) return res.status(403).json({ success: false, message: 'Use a workplace account.' });
    const businessId = await getBusinessProfileId(req);
    const journal = await repairJournal(getPrisma(req), {
        businessId, recordId: req.params.id, user: req.user, command: write ? (req.body || {}) : null,
        asOwner: (await testingOwnerId(getPrisma(req), req)) !== null,
    });
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, journal });
});
router.get('/transit/fleet/maintenance/:id/journal', requirePermission('transit.maintenance.manage'), journalRoute(false));
router.post('/transit/fleet/maintenance/:id/journal', requirePermission('transit.maintenance.manage'), journalRoute(true));

router.patch('/transit/fleet/maintenance/:id', requirePermission('transit.maintenance.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const record = await svc.transitOpsService.updateMaintenanceStatus(req.params.id, req.body, bpId);
    res.json({ success: true, record });
}));

// Manifests
router.get('/transit/manifests/:tripId', requirePermission('transit.manifests.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const manifest = await svc.transitOpsService.getTripManifest(req.params.tripId, bpId);
    res.json({ success: true, manifest });
}));

router.get('/transit/manifests', requirePermission('transit.manifests.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const date = req.query.date || new Date().toISOString().split('T')[0];
    const manifests = await svc.transitOpsService.getDailyManifests(bpId, date);
    res.json({ success: true, manifests });
}));

router.post('/transit/manifests/board', requirePermission('transit.manifests.manage'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const result = await svc.transitOpsService.boardPassenger({
        bookingId: req.body && req.body.bookingId,
        azamanId: req.body && req.body.azamanId,
        actorUserId: req.user.id,
    }, bpId);
    // The passenger hears at once (best effort): a boarding that was not them
    // is reported before the held fare is released.
    await require('../controllers/transitController')._noticeIdCheckBoarding(req.app, result);
    res.json({ success: true, ...result });
}));

// ═══════════════════════════════════════════════════════════════════════════
// EMPLOYEE FEEDBACK
// ═══════════════════════════════════════════════════════════════════════════

router.get('/feedback', requirePermission('feedback.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const summary = await svc.feedbackService.getBusinessFeedbackSummary(bpId);
    res.json({ success: true, summary });
}));

// Feedback is given in the caller's own name: the giver is the caller's own
// active staff record in this business. It was req.body.fromEmployeeId, so
// anyone with feedback.give could file feedback as a colleague. A body
// naming someone else is refused; a caller with no staff record here (the
// owner, an admin looking in) cannot give staff feedback, since a giver must
// be a member of staff (EmployeeFeedback.giverEmployeeId). isAnonymous (true or
// false, false when left out) keeps that name out of every answer.
router.post('/feedback', requirePermission('feedback.give'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const own = await svc.prisma.businessEmployee.findFirst({
        where: { businessProfileId: bpId, userId: req.user.id, status: 'ACTIVE' },
        select: { id: true },
    });
    if (!own) {
        return res.status(403).json({ success: false, code: 'FEEDBACK_GIVER_NOT_STAFF', message: 'Feedback is given in your own name as a member of staff, and you have no active staff record in this business.' });
    }
    const named = req.body && req.body.fromEmployeeId;
    if (named && String(named) !== own.id) {
        return res.status(403).json({ success: false, code: 'FEEDBACK_GIVER_NOT_YOU', message: 'You can only give feedback as yourself.' });
    }
    const feedback = await svc.feedbackService.createFeedback({ ...req.body, fromEmployeeId: own.id, businessProfileId: bpId });
    res.status(201).json({ success: true, feedback: withoutHiddenGiver(feedback) });
}));

router.get('/feedback/for/:employeeId', requirePermission('feedback.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const feedback = await svc.feedbackService.getFeedbackForEmployee(req.params.employeeId, bpId);
    res.json({ success: true, feedback });
}));

router.get('/feedback/by/:employeeId', requirePermission('feedback.view'), wrap(async (req, res) => {
    const svc = getServices(req);
    const bpId = await getBusinessProfileId(req);
    const feedback = await svc.feedbackService.getFeedbackByEmployee(req.params.employeeId, bpId, req.user.id);
    res.json({ success: true, feedback });
}));


// ═══════════════════════════════════════════════════════════════════════════════
// MOOLRE COMPETITION — Transit Cargo & Restaurant Inventory
// ═══════════════════════════════════════════════════════════════════════════════

// ── TRANSIT: CARGO MANAGEMENT ─────────────────────────────────────────────────

// GET /api/business-os/transit/cargo — list cargo for a trip
router.get('/transit/cargo', requirePermission('transit.cargo.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { tripId, status } = req.query;
    const where = { businessProfileId: bpId };
    if (tripId) where.transitTripId = tripId;
    if (status) where.status = status;
    const parcels = await prisma.cargoParcel.findMany({
        where,
        include: {
            transitTrip: { select: { origin: true, destination: true, departureAt: true, routeName: true } },
        },
        orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, parcels });
}));

// POST /api/business-os/transit/cargo — create cargo parcel
router.post('/transit/cargo', requirePermission('transit.cargo.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const {
        transitTripId, senderName, senderPhone, receiverName, receiverPhone,
        receiverAddress, description, weightKg, priceUsdc, priceGhs, fragile, notes,
    } = req.body;
    // Cedi first: a parcel's price is entered in cedis (priceGhs). priceUsdc is
    // the legacy figure and is only stored when sent; nothing is converted.
    const { parseCediAmount, isSent } = require('../services/cediAmount');
    let parcelPriceGhs = null;
    if (isSent(priceGhs)) {
        try {
            parcelPriceGhs = parseCediAmount(priceGhs, 'The parcel price', { allowZero: true });
        } catch (e) {
            return res.status(400).json({ success: false, code: e.code, message: e.message });
        }
    }
    const legacyUsdc = isSent(priceUsdc) ? parseFloat(priceUsdc) : null;
    if (legacyUsdc !== null && !Number.isFinite(legacyUsdc)) {
        return res.status(400).json({ success: false, message: 'priceUsdc must be a number' });
    }
    if (parcelPriceGhs === null && legacyUsdc === null) {
        return res.status(400).json({ success: false, code: 'CEDI_AMOUNT_INVALID', message: 'The parcel price is required, in cedis.' });
    }
    const trip = await prisma.transitTrip.findFirst({
        where: { id: transitTripId, businessProfileId: bpId },
    });
    if (!trip) return res.status(404).json({ success: false, message: 'Trip not found' });
    const parcel = await prisma.cargoParcel.create({
        data: {
            transitTripId, businessProfileId: bpId,
            senderName, senderPhone, receiverName, receiverPhone,
            receiverAddress, description,
            weightKg: parseFloat(weightKg), priceUsdc: legacyUsdc, priceGhs: parcelPriceGhs,
            fragile: fragile === true || fragile === 'true', notes,
        },
    });
    res.json({ success: true, parcel });
}));

// PATCH /api/business-os/transit/cargo/:id — set the parcel's price in cedis
// (also clears the dash on a parcel entered before cedi prices).
router.patch('/transit/cargo/:id', requirePermission('transit.cargo.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { parseCediAmount, isSent } = require('../services/cediAmount');
    if (!isSent(req.body.priceGhs)) {
        return res.status(400).json({ success: false, code: 'CEDI_AMOUNT_INVALID', message: 'priceGhs is required.' });
    }
    let priceGhs;
    try {
        priceGhs = parseCediAmount(req.body.priceGhs, 'The parcel price', { allowZero: true });
    } catch (e) {
        return res.status(400).json({ success: false, code: e.code, message: e.message });
    }
    const result = await prisma.cargoParcel.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data: { priceGhs },
    });
    if (!result.count) return res.status(404).json({ success: false, message: 'Parcel not found' });
    const parcel = await prisma.cargoParcel.findFirst({ where: { id: req.params.id, businessProfileId: bpId } });
    res.json({ success: true, parcel });
}));

// PATCH /api/business-os/transit/cargo/:id/status — update cargo status
router.patch('/transit/cargo/:id/status', requirePermission('transit.cargo.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { status } = req.body;
    const validStatuses = ['PENDING', 'LOADED', 'IN_TRANSIT', 'DELIVERED', 'RETURNED', 'LOST'];
    if (!validStatuses.includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status' });
    }
    const updateData = { status };
    if (status === 'LOADED') updateData.loadedAt = new Date();
    if (status === 'DELIVERED') updateData.deliveredAt = new Date();
    const result = await prisma.cargoParcel.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data: updateData,
    });
    if (!result.count) return res.status(404).json({ success: false, message: 'Parcel not found' });
    res.json({ success: true });
}));

// DELETE /api/business-os/transit/cargo/:id — remove cargo parcel
router.delete('/transit/cargo/:id', requirePermission('transit.cargo.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const result = await prisma.cargoParcel.deleteMany({
        where: { id: req.params.id, businessProfileId: bpId, status: 'PENDING' },
    });
    if (!result.count) return res.status(404).json({ success: false, message: 'Parcel not found or already loaded' });
    res.json({ success: true });
}));

// POST /api/business-os/transit/irops/reassign — vehicle breakdown reassignment
router.post('/transit/irops/reassign', requirePermission('transit.trips.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { sourceTripId, targetVehicleId, reason, departureAt } = req.body;
    if (!sourceTripId || !targetVehicleId) {
        return res.status(400).json({ success: false, message: 'sourceTripId and targetVehicleId are required' });
    }
    // The moved passengers' boarding windows and payout holds follow this
    // departure: it may not be in the past.
    if (departureAt !== undefined && departureAt !== null) {
        const at = new Date(departureAt);
        if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() - 5 * 60 * 1000) {
            return res.status(400).json({ success: false, code: 'DEPARTURE_IN_PAST', message: 'departureAt must be a valid time that has not passed.' });
        }
    }
    const sourceTrip = await prisma.transitTrip.findFirst({
        where: { id: sourceTripId, businessProfileId: bpId },
        select: { id: true },
    });
    if (!sourceTrip) return res.status(404).json({ success: false, message: 'Source trip not found' });
    const targetVehicle = await prisma.transitVehicle.findFirst({
        where: { id: targetVehicleId, businessProfileId: bpId, isActive: true },
    });
    if (!targetVehicle) return res.status(404).json({ success: false, message: 'Target vehicle not found or not active' });

    // Seats, bookings (PENDING, CONFIRMED and boarded), vehicle, departures,
    // escrows, cargo and both seat counters move together, or nothing does
    // (services/transitTripReassign documents every rule).
    const { reassignTripTx } = require('../services/transitTripReassign');
    let result;
    try {
        result = await prisma.$transaction((tx) => reassignTripTx(tx, {
            businessProfileId: bpId, sourceTripId, targetVehicle, departureAt, reason,
        }));
    } catch (err) {
        if (err && err.code && err.httpStatus) {
            return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message, ...(err.detail ? { detail: err.detail } : {}) });
        }
        throw err;
    }

    // After the commit: every moved passenger is told the coach changed, their
    // seat (if it moved), the departure, and that they may cancel with
    // everything back. Never rolls the reassignment back.
    let told = null;
    try {
        const seatMoves = new Map(result.seatChanges.map((c) => [c.bookingId, c]));
        const plate = targetVehicle.licensePlate ? ` (${targetVehicle.licensePlate})` : '';
        const when = new Date(result.newTrip.departureAt).toISOString().slice(11, 16);
        told = await require('../services/transitPassengerNotice').notifyTripPassengers(prisma, {
            tripId: result.newTrip.id,
            title: 'Your coach has changed',
            action: 'TRANSIT_TRIP_REASSIGNED',
            extra: { fromTripId: sourceTripId, newTripId: result.newTrip.id, departureAt: result.newTrip.departureAt, ...(reason ? { reason: String(reason).slice(0, 200) } : {}) },
            bodyFor: (b) => require('../services/transitPassengerNotice').reassignedBody(b, {
                trip: result.newTrip, plate, when, moved: seatMoves.get(b.id),
            }),
        });
    } catch (err) {
        logger.warn({ err: err.message, newTripId: result.newTrip.id }, '[irops/reassign] passenger notice failed');
    }
    res.json({
        success: true,
        passengersTold: told ? told.told : null,
        // Counter tickets without the app: told by SMS, or not reachable.
        passengersToldBySms: told ? (told.bySms || 0) : null,
        passengersNotReached: told ? (told.notReached || 0) : null,
        message: `Reassigned ${result.passengerCount} passengers and ${result.cargoCount} cargo items to replacement vehicle`,
        newTripId: result.newTrip.id,
        passengerCount: result.passengerCount, cargoCount: result.cargoCount,
        // Passengers who now sit somewhere else, so the operator can tell them.
        seatChanges: result.seatChanges,
    });
}));

// ── RESTAURANT: INVENTORY MANAGEMENT ──────────────────────────────────────────
// ── MODULE 05: TRANSIT ROUTE TEMPLATES ────────────────────────────────────────

// GET /api/business-os/transit/routes — list route templates
router.get('/transit/routes', requirePermission('transit.trips.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const templates = await prisma.transitRouteTemplate.findMany({
        where: { businessProfileId: bpId },
        include: { vehicle: true },
        orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, templates });
}));

// POST /api/business-os/transit/routes — create route template
router.post('/transit/routes', requirePermission('transit.trips.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    // Cedi first: a route's fare is entered in cedis (typicalFareGhs).
    let typicalFareGhs = null;
    if (req.body.typicalFareGhs != null && req.body.typicalFareGhs !== '') {
        try {
            typicalFareGhs = require('../services/transitFares').parseFareGhs(req.body.typicalFareGhs, 'The route fare');
        } catch (e) {
            return res.status(400).json({ success: false, code: e.code, message: e.message });
        }
    }
    const tpl = await prisma.transitRouteTemplate.create({
        data: {
            businessProfileId: bpId,
            name: req.body.name,
            origin: req.body.origin,
            destination: req.body.destination,
            typicalFareUsdc: req.body.typicalFareUsdc || 0,
            typicalFareGhs,
            typicalDurationMins: req.body.typicalDurationMins || null,
            vehicleId: req.body.vehicleId || null,
            defaultDepartureTimes: req.body.defaultDepartureTimes || null,
            notes: req.body.notes || null,
            isActive: true,
        },
        include: { vehicle: true },
    });
    res.status(201).json({ success: true, template: tpl });
}));

// DELETE /api/business-os/transit/routes/:id — delete route template
router.delete('/transit/routes/:id', requirePermission('transit.trips.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const tpl = await prisma.transitRouteTemplate.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!tpl) return res.status(404).json({ success: false, message: 'Route template not found' });
    await prisma.transitRouteTemplate.delete({ where: { id: req.params.id } });
    res.json({ success: true });
}));

// POST /api/business-os/transit/routes/generate-trips — generate trips from template
router.post('/transit/routes/generate-trips', requirePermission('transit.trips.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { templateId, startDate, daysAhead } = req.body;
    if (!templateId || !startDate) {
        return res.status(400).json({ success: false, message: 'templateId and startDate are required' });
    }
    const tpl = await prisma.transitRouteTemplate.findFirst({
        where: { id: templateId, businessProfileId: bpId },
    });
    if (!tpl) return res.status(404).json({ success: false, message: 'Route template not found' });
    // A trip needs a coach: a template without one cannot make trips.
    if (!tpl.vehicleId) {
        return res.status(409).json({ success: false, code: 'TEMPLATE_NO_VEHICLE', message: 'Pick a vehicle for this route first, then make its trips.' });
    }
    if (tpl.typicalFareGhs == null && !(Number(tpl.typicalFareUsdc) > 0)) {
        return res.status(409).json({ success: false, code: 'TEMPLATE_NO_FARE', message: 'Set this route fare in cedis first, then make its trips.' });
    }
    // Days are Ghana days (UTC all year): times are HH:MM in Accra.
    const start = /^\d{4}-\d{2}-\d{2}$/.test(String(startDate)) ? new Date(`${startDate}T00:00:00.000Z`) : new Date(startDate);
    if (Number.isNaN(start.getTime())) return res.status(400).json({ success: false, code: 'DATE_INVALID', message: 'startDate is not a valid day.' });
    const days = Math.min(Math.max(parseInt(daysAhead, 10) || 30, 1), 90);
    const departureTimes = (Array.isArray(tpl.defaultDepartureTimes) && tpl.defaultDepartureTimes.length)
        ? tpl.defaultDepartureTimes : ['07:00'];
    // Seats from the coach's seat map (real seats only), as for a single trip.
    const vehicle = await prisma.transitVehicle.findUnique({ where: { id: tpl.vehicleId }, include: { seatMap: true } });
    const seatsPerTrip = vehicle && vehicle.seatMap
        ? require('../services/transitSeatLayout').bookableSeats(vehicle.seatMap.layout).length
        : (vehicle ? vehicle.capacity : 0);
    const created = [];
    let skipped = 0;
    const now = Date.now();
    for (let d = 0; d < days; d++) {
        for (const timeStr of departureTimes) {
            const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr));
            if (!m) { skipped++; continue; }
            const departureAt = new Date(start.getTime() + d * 86400000 + (Number(m[1]) * 60 + Number(m[2])) * 60000);
            // A departure that has passed, or one the coach already makes, is skipped.
            if (departureAt.getTime() <= now) { skipped++; continue; }
            const exists = await prisma.transitTrip.findFirst({
                where: { vehicleId: tpl.vehicleId, departureAt, status: { not: 'CANCELLED' } }, select: { id: true },
            });
            if (exists) { skipped++; continue; }
            const arrivalAt = tpl.typicalDurationMins
                ? new Date(departureAt.getTime() + tpl.typicalDurationMins * 60000) : null;
            const trip = await prisma.transitTrip.create({
                data: {
                    businessProfileId: bpId, vehicleId: tpl.vehicleId,
                    routeName: tpl.name, origin: tpl.origin, destination: tpl.destination,
                    departureAt, arrivalAt, fareUsdc: tpl.typicalFareUsdc, fareGhs: tpl.typicalFareGhs,
                    availableSeats: seatsPerTrip,
                    status: 'SCHEDULED',
                },
            });
            created.push(trip);
        }
    }
    res.status(201).json({ success: true, count: created.length, skipped, trips: created });
}));

// POST /api/business-os/transit/trips/:id/status — the crew's taps
// { status: BOARDING | DELAYED | DEPARTED | ARRIVED, reason?, minutes?, eventId?, at? }
// The conductor or driver (Manage boarding) or the desk (Manage trips). Every
// passenger is told after the change commits. A replayed eventId (an offline
// phone syncing twice) changes nothing and tells nobody again
// (services/transitTripStatusService documents every rule).
router.post('/transit/trips/:id/status', requirePermission(['transit.trips.manage', 'transit.manifests.manage']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { applyTripStatus, tellPassengers } = require('../services/transitTripStatusService');
    let result;
    try {
        result = await applyTripStatus(prisma, {
            tripId: req.params.id, businessProfileId: bpId, body: req.body || {}, actorUserId: req.user.id,
        });
    } catch (err) {
        if (err && err.code && err.httpStatus) {
            return res.status(err.httpStatus).json({
                success: false, code: err.code, message: err.message,
                ...(err.trip ? { trip: err.trip } : {}),
                ...(err.earliestAt ? { earliestAt: err.earliestAt } : {}),
            });
        }
        throw err;
    }
    let told = null;
    if (!result.replayed) {
        try {
            told = await tellPassengers(prisma, result, { notify: req.app.get('notificationService') });
        } catch (err) {
            logger.warn({ err: err.message, tripId: result.trip.id }, '[transit/status] passenger notice failed');
        }
    }
    // Arrived: the operator's money for the trip settles in one go
    // (services/transitTripSettlement). Straight away only for someone who
    // manages trips; a conductor's Arrived settles at metadata.settleAfter
    // (workers/transitSettlementWorker), unless a manager settles sooner. A
    // failure here never undoes the arrival; Settle trip runs it again.
    let settlement = null;
    const perms = Array.isArray(req.resolvedPermissions) ? req.resolvedPermissions : [];
    const managesTrips = perms.includes('*') || perms.includes('transit.trips.manage');
    if (!result.replayed && result.event === 'ARRIVED' && !managesTrips) {
        const after = result.trip.metadata && result.trip.metadata.settleAfter;
        settlement = { scheduled: true, settleAfter: after || null };
    } else if (!result.replayed && result.event === 'ARRIVED') {
        try {
            const { settleTrip } = require('../services/transitTripSettlement');
            const s = await settleTrip(prisma, { tripId: result.trip.id, businessProfileId: bpId, actorUserId: req.user.id });
            settlement = { settled: s.settled.length, failed: s.settled.filter((x) => x.outcome === 'FAILED').length, money: s.report.money };
        } catch (err) {
            logger.warn({ err: err.message, tripId: result.trip.id }, '[transit/status] settlement on arrival failed');
        }
    }
    const { metadata, ...trip } = result.trip;
    const meta = metadata && typeof metadata === 'object' ? metadata : {};
    res.json({
        success: true,
        replayed: result.replayed,
        passengersTold: told ? told.told : 0,
        // Counter tickets without the app: told by SMS, or not reachable.
        passengersToldBySms: told ? (told.bySms || 0) : 0,
        passengersNotReached: told ? (told.notReached || 0) : 0,
        settlement,
        trip: {
            ...trip,
            delay: meta.delay || null,
            boardingAt: meta.boardingAt || null,
            departedAt: meta.departedAt || null,
            arrivedAt: meta.arrivedAt || null,
            settleAfter: meta.settleAfter || null,
        },
    });
}));

// POST /api/business-os/transit/trips/:id/settle — settle an arrived trip
// again (bookings boarded or fixed after the first run). Safe to repeat.
router.post('/transit/trips/:id/settle', requirePermission('transit.trips.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { settleTrip } = require('../services/transitTripSettlement');
    try {
        const result = await settleTrip(prisma, { tripId: req.params.id, businessProfileId: bpId, actorUserId: req.user.id });
        res.json({ success: true, ...result });
    } catch (err) {
        if (err && err.code && err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        throw err;
    }
}));

// GET /api/business-os/transit/trips/:id/report — seats filled, app vs
// counter, boarded and not, and the trip's money in cedis.
router.get('/transit/trips/:id/report', requirePermission(['transit.trips.view', 'transit.trips.manage']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { tripReport } = require('../services/transitTripSettlement');
    try {
        res.json({ success: true, report: await tripReport(prisma, { tripId: req.params.id, businessProfileId: bpId }) });
    } catch (err) {
        if (err && err.code && err.httpStatus) return res.status(err.httpStatus).json({ success: false, code: err.code, message: err.message });
        throw err;
    }
}));

// GET /api/business-os/transit/manifests/:tripId/export — the passenger list
// as CSV (one row per seat), to print or open in a spreadsheet.
router.get('/transit/manifests/:tripId/export', requirePermission('transit.manifests.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { manifestCsv } = require('../services/transitTripSettlement');
    try {
        const csv = await manifestCsv(prisma, { tripId: req.params.tripId, businessProfileId: bpId });
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="passengers-${String(req.params.tripId).replace(/[^A-Za-z0-9_-]/g, '')}.csv"`);
        res.setHeader('Cache-Control', 'no-store');
        res.send(csv);
    } catch (err) {
        const status = err && (err.httpStatus || err.status);
        if (status) return res.status(status).json({ success: false, code: err.code, message: err.message });
        throw err;
    }
}));

// ═══════════════════════════════════════════════════════════════════════════
// RIDE: THE STATION COUNTER (services/transitCounterSaleService.js)
// An agent with 'transit.counter.sell' sells seats on the same seat map and
// holds as the app: cash at the counter, or held in the passenger's name for
// them to pay from their own wallet in the app.
// ═══════════════════════════════════════════════════════════════════════════
const _counterFail = (res, err) => {
    const status = err && (err.httpStatus || err.status);
    if (!status || !err.code) throw err;
    return res.status(status).json({
        success: false, code: err.code, message: err.message,
        ...(err.seats ? { seats: err.seats } : {}),
        ...(err.totalGhs ? { totalGhs: err.totalGhs } : {}),
    });
};
const _counterSvc = () => require('../services/transitCounterSaleService');

// GET /api/business-os/transit/counter/setup — what the counter can do here:
// whether tickets can go by SMS (the admin switch AND this business's SMS
// channel).
router.get('/transit/counter/setup', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const [settings, config] = await Promise.all([
        prisma.globalSettings.findUnique({ where: { id: 1 }, select: { rideCounterSmsEnabled: true } }),
        prisma.businessMessagingConfig.findUnique({ where: { businessProfileId: bpId }, select: { smsConnected: true } }),
    ]);
    const smsSwitch = !!(settings && settings.rideCounterSmsEnabled);
    const smsConnected = !!(config && config.smsConnected);
    res.json({
        success: true,
        currency: 'GHS',
        paidBy: ['CASH', 'WALLET'],
        sms: { available: smsSwitch && smsConnected, adminSwitch: smsSwitch, channelConnected: smsConnected },
    });
}));

// GET /api/business-os/transit/counter/trips?date=YYYY-MM-DD — this
// business's departures still on sale that day (default: today), in cedis.
router.get('/transit/counter/trips', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const raw = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
    const day = raw ? new Date(`${raw}T00:00:00.000Z`) : new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z');
    if (Number.isNaN(day.getTime())) return res.status(400).json({ success: false, code: 'BAD_DATE', message: 'Use a date like 2026-12-24.' });
    const next = new Date(day.getTime() + 24 * 60 * 60 * 1000);
    const now = new Date();
    const trips = await prisma.transitTrip.findMany({
        where: {
            businessProfileId: bpId,
            departureAt: { gte: day > now ? day : now, lt: next },
            status: { notIn: ['CANCELLED', 'DEPARTED', 'ARRIVED', 'COMPLETED'] },
        },
        orderBy: { departureAt: 'asc' },
        select: {
            id: true, routeName: true, origin: true, destination: true, departureAt: true, status: true,
            availableSeats: true, fareGhs: true,
            vehicle: { select: { capacity: true, licensePlate: true, type: true } },
        },
    });
    const fares = require('../services/transitFares');
    res.json({
        success: true,
        trips: trips.map((t) => {
            const fareGhs = fares.ghsOrNull(t.fareGhs);
            return {
                id: t.id, routeName: t.routeName || null, origin: t.origin, destination: t.destination,
                departureAt: t.departureAt, status: t.status, availableSeats: t.availableSeats,
                capacity: t.vehicle ? t.vehicle.capacity : null,
                vehicle: t.vehicle ? { licensePlate: t.vehicle.licensePlate || null, type: t.vehicle.type || null } : null,
                // A trip with no cedi fare cannot be sold at the counter.
                fareGhs: fareGhs ? fareGhs.toFixed(2) : null,
                sellable: !!fareGhs,
            };
        }),
    });
}));

// GET /api/business-os/transit/counter/trips/:id/seats — the seat map as the
// app sees it (taken, held, free), the agent's own hold marked, cedi fares.
router.get('/transit/counter/trips/:id/seats', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const trip = await prisma.transitTrip.findUnique({ where: { id: String(req.params.id) }, select: { businessProfileId: true } });
    if (!trip || trip.businessProfileId !== bpId) return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Trip not found.' });
    const { getTripSeatAvailability } = require('../services/transitBookingService');
    const out = await getTripSeatAvailability(prisma, { tripId: String(req.params.id), viewerId: req.user.id });
    // Cedi only at the counter: the USDC figures are left out.
    const seats = out.seats.map(({ fare, ...seat }) => seat);
    res.json({
        success: true,
        tripId: out.tripId,
        tripStatus: out.tripStatus || null,
        currency: 'GHS',
        availableCount: out.availableCount,
        totalSeats: out.totalSeats,
        seats,
    });
}));

// POST /api/business-os/transit/counter/holds — hold seats while the buyer
// pays cash. Body { tripId, seatIds }.
router.post('/transit/counter/holds', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    try {
        const hold = await _counterSvc().holdAtCounter(prisma, {
            tripId: req.body && req.body.tripId, businessProfileId: bpId, sellerUserId: req.user.id, seatIds: req.body && req.body.seatIds,
        });
        res.status(201).json({ success: true, hold });
    } catch (err) { _counterFail(res, err); }
}));

// DELETE /api/business-os/transit/counter/holds/:holdId — the agent lets
// their own counter hold go.
router.delete('/transit/counter/holds/:holdId', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    try {
        const out = await _counterSvc().releaseCounterHold(prisma, { holdId: req.params.holdId, sellerUserId: req.user.id });
        res.json({ success: true, ...out });
    } catch (err) { _counterFail(res, err); }
}));

// POST /api/business-os/transit/counter/sales — sell seats for cash.
// Body { tripId, seatIds, passengerNames?, buyerName, buyerPhone?, sendSms?,
// expectedTotalGhs? }. Returns the booking, the printable ticket and the SMS
// status.
router.post('/transit/counter/sales', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const b = req.body || {};
    try {
        const out = await _counterSvc().sellForCash(prisma, {
            tripId: b.tripId, businessProfileId: bpId, sellerUserId: req.user.id, seatIds: b.seatIds,
            passengerNames: b.passengerNames, buyerName: b.buyerName, buyerPhone: b.buyerPhone,
            sendSms: b.sendSms === true, expectedTotalGhs: b.expectedTotalGhs,
        });
        try {
            require('../src/sockets/liveChannels').emitTrip(out.booking.tripId, { tripId: out.booking.tripId, seatsChanged: true });
        } catch (_) { /* the live channel is best effort */ }
        res.status(201).json({ success: true, booking: { id: out.booking.id, bookingRef: out.booking.bookingRef, status: out.booking.status }, ticket: out.ticket, sms: out.sms });
    } catch (err) { _counterFail(res, err); }
}));

// POST /api/business-os/transit/counter/wallet-holds — hold seats in a
// passenger's name (AZM-ID) for them to pay from their own wallet in the
// app. Body { tripId, seatIds, azamanId }.
router.post('/transit/counter/wallet-holds', requirePermission('transit.counter.sell'),
    require('../middleware/rateLimitMiddleware').counterHoldAgentLimiter,
    require('../middleware/rateLimitMiddleware').counterHoldPassengerLimiter, wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const b = req.body || {};
    try {
        const out = await _counterSvc().holdForPassenger(prisma, {
            tripId: b.tripId, businessProfileId: bpId, sellerUserId: req.user.id, seatIds: b.seatIds, azamanId: b.azamanId,
            notify: req.app.get('notificationService'),
        });
        res.status(201).json({ success: true, ...out });
    } catch (err) { _counterFail(res, err); }
}));

// GET /api/business-os/transit/counter/sales/:bookingId/ticket — the ticket
// again, to reprint. POST …/ticket/sms sends it by SMS again.
router.get('/transit/counter/sales/:bookingId/ticket', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    try {
        const out = await _counterSvc().counterTicket(prisma, { bookingId: req.params.bookingId, businessProfileId: bpId });
        res.json({ success: true, ticket: out.ticket });
    } catch (err) { _counterFail(res, err); }
}));

router.post('/transit/counter/sales/:bookingId/ticket/sms', requirePermission('transit.counter.sell'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    try {
        const out = await _counterSvc().counterTicket(prisma, { bookingId: req.params.bookingId, businessProfileId: bpId, sendSms: true });
        res.json({ success: true, ticket: out.ticket, sms: out.sms });
    } catch (err) { _counterFail(res, err); }
}));

// ── Reservations paid to the operator directly (services/transitReservationService)
// GET /api/business-os/transit/reservations?tripId= — seats reserved in the
// app and not paid, with what to collect and until when they are kept.
router.get('/transit/reservations', requirePermission(['transit.counter.sell', 'transit.trips.manage', 'transit.manifests.view']), wrap(async (req, res) => {
    const reservations = await require('../services/transitReservationService').listReservations(getPrisma(req), {
        businessProfileId: await getBusinessProfileId(req),
        tripId: typeof req.query.tripId === 'string' && req.query.tripId ? req.query.tripId : null,
    });
    res.json({ success: true, currency: 'GHS', reservations });
}));

// POST /api/business-os/transit/reservations/:id/confirm — keep the seats.
// Body { paid: true, method: CASH|MOMO|BANK|CARD|OTHER } when the passenger
// paid the operator, or { paid: false } to keep them and collect later.
router.post('/transit/reservations/:id/confirm', requirePermission(['transit.counter.sell', 'transit.trips.manage']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const svc = require('../services/transitReservationService');
    const b = req.body || {};
    let out;
    try {
        out = await svc.confirmReservation(prisma, {
            bookingId: req.params.id, businessProfileId: bpId, actorUserId: req.user.id, actorName: req.user.username || null,
            paid: b.paid, method: b.method ?? null, ipAddress: req.ip || null,
        });
    } catch (err) { return _counterFail(res, err); }
    const { id, bookingRef, status, tripId } = out.booking;
    res.json({
        success: true,
        booking: { id, bookingRef, status, tripId },
        payment: out.paidDirect ? 'PAID_DIRECT' : 'UNPAID',
        confirmed: out.confirmed,
        paymentRecorded: out.paymentRecorded,
    });
    if (out.confirmed || out.paymentRecorded) {
        const io = req.app.get('socketio');
        if (io && out.booking.customerId) io.to(`user_${out.booking.customerId}`).emit('transit_booking_update', { id, bookingRef, status, tripId });
        await svc.tellPassengerConfirmed(prisma, {
            bookingId: id, notify: req.app.get('notificationService') || null, paidDirect: out.paidDirect, confirmed: out.confirmed,
        });
    }
    return undefined;
}));

// POST /api/business-os/transit/reservations/:id/release — unpaid seats go back on sale.
router.post('/transit/reservations/:id/release', requirePermission(['transit.counter.sell', 'transit.trips.manage']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const svc = require('../services/transitReservationService');
    let out;
    try {
        out = await svc.releaseReservation(prisma, {
            bookingId: req.params.id, businessProfileId: await getBusinessProfileId(req), actorUserId: req.user.id,
            actorName: req.user.username || null, ipAddress: req.ip || null,
        });
    } catch (err) { return _counterFail(res, err); }
    const { id, bookingRef, status, tripId } = out.booking;
    res.json({ success: true, booking: { id, bookingRef, status, tripId }, released: out.released });
    if (out.released) {
        const io = req.app.get('socketio');
        if (io && out.booking.customerId) io.to(`user_${out.booking.customerId}`).emit('transit_booking_update', { id, bookingRef, status, tripId });
        await svc.tellPassengerDeclined(prisma, { bookingId: id, notify: req.app.get('notificationService') || null });
    }
    return undefined;
}));

// POST /api/business-os/transit/manifests/board-ticket — the conductor boards
// a counter ticket by its QR or its booking ref and code. Body { ticket } or
// { bookingRef, code }, with scannedAt when a phone scanned it offline.
router.post('/transit/manifests/board-ticket', requirePermission('transit.manifests.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const b = req.body || {};
    try {
        const out = await _counterSvc().boardCounterTicket(prisma, {
            businessProfileId: bpId, ticket: b.ticket, bookingRef: b.bookingRef, code: b.code, actorUserId: req.user.id,
            scannedAt: b.scannedAt,
        });
        res.json(out);
    } catch (err) { _counterFail(res, err); }
}));

// POST /api/business-os/transit/trips/:id/cancel — cancel trip with refund handling
router.post('/transit/trips/:id/cancel', requirePermission('transit.trips.manage'), wrap(async (req, res) => {
    // r27/P0-A: the cancellation orchestration (booking claims + canonical
    // escrow refunds, exactly-once, recoverable) lives in
    // services/transitTripCancellationService.js — the route holds no
    // refund/ledger logic of its own.
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { cancelTripWithRefunds } = require('../services/transitTripCancellationService');
    const result = await cancelTripWithRefunds(prisma, { tripId: req.params.id, businessProfileId: bpId, actorUserId: req.user.id, app: req.app });
    if (result.notFound) return res.status(404).json({ success: false, message: 'Trip not found' });
    if (result.summary.failed > 0) {
        // Explicit partial failure: failed bookings remain in their prior
        // state (the trip may already be CANCELLED if a late booking failed
        // in the second sweep), nothing was silently stranded, and retrying
        // reprocesses them.
        return res.status(502).json({
            success: false,
            message: 'Trip cancellation partially failed — retry to resolve the remaining bookings. No booking was cancelled without its escrow being resolved.',
            ...result,
        });
    }
    res.json({
        success: true,
        message: `Trip ${result.cancelled ? 'cancelled' : 'already cancelled'}.${result.summary.refunded ? ` ${result.summary.refunded} booking(s) refunded.` : ''}`
            + `${result.summary.toGiveBack.payments ? ` You have to give back GH₵ ${result.summary.toGiveBack.amountGhs} that was paid to you directly.` : ''}`,
        ...result,
    });
}));

// GET /api/business-os/transit/maintenance/overdue — get vehicles with overdue maintenance
router.get('/transit/maintenance/overdue', requirePermission('transit.maintenance.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const vehicles = await prisma.transitVehicle.findMany({
        where: { businessProfileId: bpId, isActive: true },
        include: { maintenances: { where: { status: 'SCHEDULED' }, orderBy: { scheduledDate: 'asc' } } },
    });
    const now = new Date();
    const overdue = vehicles.filter(v => v.maintenances.some(m => new Date(m.scheduledDate) < now))
        .map(v => ({ id: v.id, make: v.make, model: v.model, licensePlate: v.licensePlate,
            overdueSince: v.maintenances.find(m => new Date(m.scheduledDate) < now)?.scheduledDate }));
    res.json({ success: true, overdue });
}));

// PATCH /api/business-os/transit/cargo/:id/proof — attach proof of delivery
router.patch('/transit/cargo/:id/proof', requirePermission('transit.cargo.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const cargo = await prisma.cargoParcel.findFirst({ where: { id: req.params.id, businessProfileId: bpId } });
    if (!cargo) return res.status(404).json({ success: false, message: 'Cargo parcel not found' });
    const updated = await prisma.cargoParcel.update({
        where: { id: req.params.id },
        data: {
            proofOfDeliveryUrl: req.body.proofOfDeliveryUrl,
            status: cargo.status === 'IN_TRANSIT' ? 'DELIVERED' : cargo.status,
            deliveredAt: cargo.status === 'IN_TRANSIT' ? new Date() : cargo.deliveredAt,
        },
    });
    res.json({ success: true, cargo: updated });
}));


// GET /api/business-os/restaurant/inventory — list inventory items
router.get('/restaurant/inventory', requirePermission('restaurant.inventory.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const items = await prisma.inventoryItem.findMany({
        where: { businessProfileId: bpId, isActive: true },
        include: {
            recipeIngredients: { include: { product: { select: { name: true, id: true } } } },
        },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
    });
    const annotated = items.map(item => ({
        ...item,
        isLowStock: item.currentStock <= item.minimumStock,
        isOutOfStock: item.currentStock <= 0,
        totalCostGhs: item.currentStock * item.costPerUnit,
    }));
    res.json({ success: true, items: annotated });
}));

// POST /api/business-os/restaurant/inventory — create inventory item
router.post('/restaurant/inventory', requirePermission('restaurant.inventory.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { name, unit, currentStock, minimumStock, costPerUnit, category, supplier } = req.body;
    try {
        const item = await prisma.inventoryItem.create({
            data: {
                businessProfileId: bpId, name, unit,
                currentStock: parseFloat(currentStock),
                minimumStock: parseFloat(minimumStock || 0),
                costPerUnit: parseFloat(costPerUnit),
                category, supplier,
            },
        });
        res.json({ success: true, item });
    } catch (e) {
        if (e.code === 'P2002') return res.status(400).json({ success: false, message: 'An ingredient with this name already exists' });
        throw e;
    }
}));

// PATCH /api/business-os/restaurant/inventory/:id — update stock or details
router.patch('/restaurant/inventory/:id', requirePermission('restaurant.inventory.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { currentStock, minimumStock, costPerUnit, category, supplier, adjustment } = req.body;
    const existing = await prisma.inventoryItem.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'Item not found' });

    // §r41 — DB-BOUNDARY ADJUSTMENT (final-audit: lost-update race).
    // The old code computed `existing.currentStock + adjustment` from the
    // stale pre-read and wrote an ABSOLUTE value: a concurrent restock
    // (inventoryRestockService atomic increment), recipe deduction
    // (guarded atomic decrement) or POS deduction committing between the
    // read and the write was silently overwritten.
    //
    // The adjustment is now ONE atomic SQL expression on the locked row —
    // GREATEST(0, currentStock + adjustment) preserves the documented
    // floor-at-zero adjustment semantics, and the tenant predicate is
    // mutation-level (a foreign item is indistinguishable from a missing
    // one). An explicit `currentStock` total no longer replaces the stock
    // (see below).
    if (adjustment !== undefined) {
        const adj = parseFloat(adjustment);
        if (!Number.isFinite(adj)) {
            return res.status(400).json({ success: false, message: 'adjustment must be a finite number' });
        }
        const updatedRows = await prisma.$executeRaw`
            UPDATE "InventoryItem"
            SET "currentStock" = GREATEST(0, "currentStock" + ${adj}),
                "updatedAt" = now()
            WHERE "id" = ${req.params.id} AND "businessProfileId" = ${bpId}`;
        if (updatedRows === 0) {
            return res.status(404).json({ success: false, message: 'Item not found' });
        }
        const item = await prisma.inventoryItem.findUnique({ where: { id: req.params.id } });
        return res.json({ success: true, item });
    }

    // Stock changes only through a restock (which books its cost) or an
    // adjustment (the atomic change above). A `currentStock` total from the
    // edit form was written as given: an edit saved after a restock put the
    // old total back, wiping the restock while its supply-ledger entry
    // stayed. A total that would change the stock is now refused, with
    // nothing changed; the total the item already holds (an edit form sends
    // it back with the other fields) is accepted and changes nothing.
    if (currentStock !== undefined) {
        const sent = parseFloat(currentStock);
        if (!Number.isFinite(sent) || sent !== Number(existing.currentStock)) {
            return res.status(409).json({
                success: false,
                code: 'STOCK_CHANGE_NEEDS_ADJUSTMENT',
                message: 'Stock is changed by a restock or an adjustment (send adjustment: the change, such as -3), not by a new total: a total from an edit form can undo a restock made meanwhile. Nothing was changed.',
                currentStock: existing.currentStock,
            });
        }
    }
    const updateData = {};
    if (minimumStock !== undefined) updateData.minimumStock = parseFloat(minimumStock);
    if (costPerUnit !== undefined) updateData.costPerUnit = parseFloat(costPerUnit);
    if (category !== undefined) updateData.category = category;
    if (supplier !== undefined) updateData.supplier = supplier;
    const item = await prisma.inventoryItem.update({
        where: { id: req.params.id }, data: updateData,
    });
    res.json({ success: true, item });
}));

// GET /api/business-os/restaurant/recipes — get recipe costs per product
router.get('/restaurant/recipes', requirePermission('restaurant.inventory.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const products = await prisma.businessProduct.findMany({
        where: { businessProfileId: bpId },
        include: { recipeIngredients: { include: { inventoryItem: true } } },
    });
    // The dish's price in cedis: the merchant's confirmed cedi price, an exact
    // 2dp string through the same resolver the till uses. null when the dish has
    // no cedi price (shown as a dash); never derived from priceUsdc.
    const priceService = require('../services/businessPriceService');
    const resolvedGhs = await priceService.resolveEffectiveGhsPrices(prisma, products.map(p => p.id));
    const withCost = products.map(p => ({
        id: p.id, name: p.name, priceUsdc: p.priceUsdc,
        priceGhs: resolvedGhs.get(p.id)
            ? priceService.pesewasToGhsString(priceService.toPesewas(resolvedGhs.get(p.id).amountExact))
            : null,
        ingredients: p.recipeIngredients.map(ri => ({
            id: ri.id, inventoryItemId: ri.inventoryItemId,
            inventoryItemName: ri.inventoryItem.name, unit: ri.inventoryItem.unit,
            quantityRequired: ri.quantityRequired,
            // r39/P1 — exact Decimal costing (no float coercion via *).
            costGhs: new Prisma.Decimal(ri.quantityRequired).mul(new Prisma.Decimal(ri.inventoryItem.costPerUnit)),
        })),
        // r39/P1 — exact Decimal aggregation for the recipe cost total.
        totalCostGhs: p.recipeIngredients.reduce(
            (sum, ri) => sum.plus(new Prisma.Decimal(ri.quantityRequired).mul(new Prisma.Decimal(ri.inventoryItem.costPerUnit))),
            new Prisma.Decimal(0)
        ),
    }));
    res.json({ success: true, products: withCost });
}));

// POST /api/business-os/restaurant/recipes/:productId/link — link ingredient to product
router.post('/restaurant/recipes/:productId/link', requirePermission('restaurant.inventory.manage'), wrap(async (req, res) => {
    // r34/C — a recipe ingredient joins a business product to a business
    // inventory item; the downstream deduction path follows exactly this
    // relationship, so BOTH objects must provably belong to the caller's
    // effective business before the upsert. A foreign product or item is
    // indistinguishable from a nonexistent one (404) and can never poison
    // the deduction chain. Quantity is validated explicitly: finite,
    // strictly positive, at most 8 decimal places.
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { inventoryItemId, quantityRequired } = req.body;
    if (!inventoryItemId || typeof inventoryItemId !== 'string') {
        return res.status(400).json({ success: false, message: 'inventoryItemId is required' });
    }
    const qty = Number(quantityRequired);
    if (!Number.isFinite(qty) || qty <= 0 || Math.abs(qty * 1e8 - Math.round(qty * 1e8)) > 1e-6) {
        return res.status(400).json({ success: false, message: 'quantityRequired must be a positive number with at most 8 decimal places' });
    }
    const product = await prisma.businessProduct.findFirst({
        where: { id: req.params.productId, businessProfileId: bpId },
        select: { id: true },
    });
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    const invItem = await prisma.inventoryItem.findFirst({
        where: { id: inventoryItemId, businessProfileId: bpId },
        select: { id: true },
    });
    if (!invItem) return res.status(404).json({ success: false, message: 'Inventory item not found' });

    // Mutation boundary: the upsert selector is the composite
    // {productId, inventoryItemId} of two verified same-business objects.
    // Concurrent duplicate links converge: the losing racer hits P2002 and
    // falls back to a tenant-predicated updateMany (count 0 → 404).
    try {
        const link = await prisma.recipeIngredient.upsert({
            where: { productId_inventoryItemId: { productId: req.params.productId, inventoryItemId } },
            create: { productId: req.params.productId, inventoryItemId, quantityRequired: qty },
            update: { quantityRequired: qty },
        });
        return res.json({ success: true, link });
    } catch (e) {
        if (e?.code !== 'P2002') throw e;
        const converged = await prisma.recipeIngredient.updateMany({
            where: {
                productId: req.params.productId, inventoryItemId,
                product: { businessProfileId: bpId },
                inventoryItem: { businessProfileId: bpId },
            },
            data: { quantityRequired: qty },
        });
        if (converged.count === 0) return res.status(404).json({ success: false, message: 'Recipe link not found' });
        const link = await prisma.recipeIngredient.findUnique({
            where: { productId_inventoryItemId: { productId: req.params.productId, inventoryItemId } },
        });
        return res.json({ success: true, link });
    }
}));

// DELETE /api/business-os/restaurant/recipes/:productId/link/:itemId — remove link
router.delete('/restaurant/recipes/:productId/link/:itemId', requirePermission('restaurant.inventory.manage'), wrap(async (req, res) => {
    // r34/C — deleting a link requires the same ownership proof as creating
    // one: both endpoints of the relationship must belong to the effective
    // business, and the delete itself carries the tenant predicate. A
    // foreign business's link can never be removed (or revealed).
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const product = await prisma.businessProduct.findFirst({
        where: { id: req.params.productId, businessProfileId: bpId },
        select: { id: true },
    });
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    const invItem = await prisma.inventoryItem.findFirst({
        where: { id: req.params.itemId, businessProfileId: bpId },
        select: { id: true },
    });
    if (!invItem) return res.status(404).json({ success: false, message: 'Inventory item not found' });
    const deleted = await prisma.recipeIngredient.deleteMany({
        where: {
            productId: req.params.productId, inventoryItemId: req.params.itemId,
            product: { businessProfileId: bpId },
            inventoryItem: { businessProfileId: bpId },
        },
    });
    if (deleted.count === 0) return res.status(404).json({ success: false, message: 'Recipe link not found' });
    res.json({ success: true });
}));

// POST /api/business-os/restaurant/inventory/deduct/:orderId — deduct inventory when order completes
router.post('/restaurant/inventory/deduct/:orderId', requirePermission('restaurant.inventory.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const order = await prisma.businessOrder.findFirst({
        where: { id: req.params.orderId, businessProfileId: bpId },
        include: { product: { include: { recipeIngredients: { include: { inventoryItem: true } } } } },
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!order.product?.recipeIngredients?.length) {
        return res.json({ success: true, message: 'No recipe configured — nothing deducted', deductions: [] });
    }
    const qty = order.quantity || 1;
    // r34/D — poisoned-recipe guard: a recipe ingredient may only ever join
    // objects of one business (the link route now enforces that), but the
    // deduction path must defend ITSELF against any historical/foreign
    // relationship: if any referenced inventory item does not belong to the
    // effective business, the whole deduction fails closed BEFORE mutating.
    const foreignIngredient = order.product.recipeIngredients.find(
        (ri) => ri.inventoryItem.businessProfileId !== bpId,
    );
    if (foreignIngredient) {
        return res.status(409).json({ success: false, message: 'Recipe configuration is invalid for this business — deduction aborted' });
    }
    const deductions = [];
    const result = await prisma.$transaction(async (tx) => {
        // r36/P1 — DEDUCT-ONCE: the per-order claim is a conditional update on
        // {id, businessProfileId, inventoryDeductedAt: null}. The winner is the
        // sole deductor; a retry (claim lost) replays the ORIGINAL outcome
        // without touching stock again, and concurrent duplicates converge.
        const claim = await tx.businessOrder.updateMany({
            where: { id: order.id, businessProfileId: bpId, inventoryDeductedAt: null },
            data: { inventoryDeductedAt: new Date() },
        });
        if (claim.count !== 1) {
            return { replay: true };
        }
        for (const ri of order.product.recipeIngredients) {
            const deductQty = ri.quantityRequired * qty;
            // r34/D — mutation-level tenant predicate: the decrement only
            // applies to this business's item. If the ingredient somehow
            // points outside the business, count === 0, the throw rolls the
            // ENTIRE deduction (including already-decremented ingredients)
            // back, and no foreign stock is ever touched.
            const claim = await tx.inventoryItem.updateMany({
                where: { id: ri.inventoryItemId, businessProfileId: bpId },
                data: { currentStock: { decrement: deductQty } },
            });
            if (claim.count === 0) {
                throw new Error(`Inventory item ${ri.inventoryItemId} does not belong to this business — deduction aborted`);
            }
            deductions.push({ ingredient: ri.inventoryItem.name, deducted: deductQty, unit: ri.inventoryItem.unit });
        }
        return { replay: false };
    });
    if (result.replay) {
        // Honest replay: stock was already deducted for this order; report
        // the SAME shape with the quantities the recipe implies — without
        // reducing stock a second time.
        return res.json({
            success: true,
            message: 'Inventory already deducted for this order',
            deductions: order.product.recipeIngredients.map((ri) => ({
                ingredient: ri.inventoryItem.name,
                deducted: ri.quantityRequired * qty,
                unit: ri.inventoryItem.unit,
            })),
            replay: true,
        });
    }
    res.json({ success: true, message: 'Inventory deducted', deductions });
}));


// ═══════════════════════════════════════════════════════════════════════════
// MODULE 01 — GOVERNANCE: PERMISSION TEMPLATES, AUDIT LOG, NOTIFICATIONS
// ═══════════════════════════════════════════════════════════════════════════

// ── Permission Templates ───────────────────────────────────────────────────

// GET /api/business-os/permission-templates — list all available templates + keys
router.get('/permission-templates', wrap(async (req, res) => {
    const { PERMISSION_KEYS, ALL_KEYS, ROLE_TEMPLATES, EMPLOYEE_ROLE_TEMPLATES, ASSIGNABLE_EMPLOYEE_ROLES } = require('../config/permissionTemplates');
    res.json({
        success: true,
        templates: ROLE_TEMPLATES,
        // r26/P0-B portal alignment — the backend-authoritative per-role
        // default permission sets, so the UI can offer ONLY the roles the
        // actor may actually assign (template within their ceiling). OWNER
        // is excluded — it is never assignable to an employee row.
        employeeTemplates: Object.fromEntries(
            ASSIGNABLE_EMPLOYEE_ROLES.map((role) => [role, EMPLOYEE_ROLE_TEMPLATES[role].permissions]),
        ),
        permissionKeys: PERMISSION_KEYS,
        allKeys: ALL_KEYS,
    });
}));

// POST /api/business-os/permission-templates — save a custom template
// (Custom templates are returned alongside system templates; they're stored
//  in a config-style JSON on the business profile's businessMeta for simplicity)
router.post('/permission-templates', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { name, permissions, description } = req.body;
    if (!name || !Array.isArray(permissions)) {
        return res.status(400).json({ success: false, message: 'name and permissions[] are required.' });
    }
    const template = { name, permissions, description: description || '', system: false, createdAt: new Date().toISOString() };
    // Read, change and write the templates with the row locked, so another
    // writer of businessMeta (the portal look, the experience blueprint) at
    // the same moment is neither lost nor loses this.
    await prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw`SELECT "businessMeta" FROM "BusinessProfile" WHERE "id" = ${bpId} FOR UPDATE`;
        const raw = locked[0]?.businessMeta;
        const meta = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        const customTemplates = Array.isArray(meta.customPermissionTemplates) ? [...meta.customPermissionTemplates] : [];
        const existing = customTemplates.findIndex(t => t.name === name);
        if (existing >= 0) {
            customTemplates[existing] = { ...customTemplates[existing], ...template };
        } else {
            customTemplates.push(template);
        }
        await tx.businessProfile.update({
            where: { id: bpId },
            data: { businessMeta: { ...meta, customPermissionTemplates: customTemplates } },
        });
    });
    res.json({ success: true, template });
}));

// ── Audit Log ───────────────────────────────────────────────────────────────

// GET /api/business-os/audit-log — paginated, filterable business audit log
router.get('/audit-log', requirePermission('audit.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { actorId, action, targetType, startDate, endDate, page = 1, limit = 50 } = req.query;
    const pageNum = Math.max(1, parseInt(page));
    const limitNum = Math.min(200, parseInt(limit) || 50);
    const skip = (pageNum - 1) * limitNum;

    // Build where clause — filter by businessProfileId in metadata JSON
    // Since AuditLog stores businessProfileId inside metadata, we filter with
    // a JSON path query. Prisma supports filtering on Json fields with
    // stringContains for PostgreSQL jsonb.
    const where = {
        AND: [
            // The _bizAudit tag + businessProfileId are set by logBusinessAudit
            { metadata: { path: ['businessProfileId'], equals: bpId } },
        ],
    };
    if (actorId) where.AND.push({ actorId: Number(actorId) });
    if (action) where.AND.push({ action: { contains: action, mode: 'insensitive' } });
    if (targetType) where.AND.push({ targetType });

    // Date range filter
    if (startDate || endDate) {
        const dateFilter = {};
        if (startDate) dateFilter.gte = new Date(startDate);
        if (endDate) dateFilter.lte = new Date(endDate);
        where.AND.push({ createdAt: dateFilter });
    }

    const [entries, total] = await Promise.all([
        prisma.auditLog.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            skip,
            take: limitNum,
        }),
        prisma.auditLog.count({ where }),
    ]);

    res.json({
        success: true,
        entries,
        pagination: {
            page: pageNum,
            limit: limitNum,
            total,
            pages: Math.ceil(total / limitNum),
        },
    });
}));

// ── Notification Preferences ─────────────────────────────────────────────────

// GET /api/business-os/notification-preferences
router.get('/notification-preferences', requirePermission('notifications.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const pref = await prisma.businessNotificationPreference.findUnique({
        where: { businessProfileId: bpId },
    });
    // Default preferences if no row exists yet
    const defaults = {
        new_order:         { portal: true,  email: true  },
        low_inventory:     { portal: true,  email: false },
        shift_no_show:     { portal: true,  email: true  },
        negative_review:   { portal: true,  email: true  },
        kyb_status_change: { portal: true,  email: true  },
        large_transaction: { portal: true,  email: true  },
        payroll_due:       { portal: true,  email: true  },
        maintenance_due:   { portal: true,  email: false },
    };
    res.json({ success: true, preferences: pref?.preferences || defaults });
}));

// PATCH /api/business-os/notification-preferences
router.patch('/notification-preferences', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { preferences } = req.body;
    if (!preferences || typeof preferences !== 'object') {
        return res.status(400).json({ success: false, message: 'preferences object is required.' });
    }
    const pref = await prisma.businessNotificationPreference.upsert({
        where: { businessProfileId: bpId },
        update: { preferences },
        create: { businessProfileId: bpId, preferences },
    });
    res.json({ success: true, preferences: pref.preferences });
}));

// ── Location Hours Exceptions ───────────────────────────────────────────────

// GET /api/business-os/locations/:locationId/hours-exceptions
router.get('/locations/:locationId/hours-exceptions', requirePermission('locations.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    // Verify the location belongs to this business
    const loc = await prisma.businessLocation.findFirst({
        where: { id: req.params.locationId, businessProfileId: bpId },
    });
    if (!loc) return res.status(404).json({ success: false, message: 'Location not found.' });
    const exceptions = await prisma.businessLocationHoursException.findMany({
        where: { locationId: req.params.locationId },
        orderBy: { date: 'asc' },
    });
    res.json({ success: true, exceptions });
}));

// POST /api/business-os/locations/:locationId/hours-exceptions
router.post('/locations/:locationId/hours-exceptions', requirePermission('locations.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const loc = await prisma.businessLocation.findFirst({
        where: { id: req.params.locationId, businessProfileId: bpId },
    });
    if (!loc) return res.status(404).json({ success: false, message: 'Location not found.' });
    const { date, isClosed, openTime, closeTime, note } = req.body;
    if (!date) return res.status(400).json({ success: false, message: 'date is required.' });
    const exception = await prisma.businessLocationHoursException.upsert({
        where: { locationId_date: { locationId: req.params.locationId, date: new Date(date) } },
        update: { isClosed: !!isClosed, openTime, closeTime, note },
        create: {
            locationId: req.params.locationId,
            date: new Date(date),
            isClosed: !!isClosed,
            openTime,
            closeTime,
            note,
        },
    });
    res.json({ success: true, exception });
}));

// DELETE /api/business-os/locations/:locationId/hours-exceptions/:exceptionId
router.delete('/locations/:locationId/hours-exceptions/:exceptionId', requirePermission('locations.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const loc = await prisma.businessLocation.findFirst({
        where: { id: req.params.locationId, businessProfileId: bpId },
    });
    if (!loc) return res.status(404).json({ success: false, message: 'Location not found.' });
    await prisma.businessLocationHoursException.delete({
        where: { id: req.params.exceptionId },
    });
    res.json({ success: true, message: 'Exception deleted.' });
}));

// ── Business Pause (Danger Zone) ────────────────────────────────────────────

// PATCH /api/business-os/pause — toggle isPausedByOwner
router.patch('/pause', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { paused } = req.body;
    const bp = await prisma.businessProfile.update({
        where: { id: bpId },
        data: { isPausedByOwner: !!paused },
        select: { isPausedByOwner: true },
    });
    // Audit log
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: paused ? 'BUSINESS_PAUSED' : 'BUSINESS_UNPAUSED',
        targetType: 'BUSINESS_PROFILE',
        targetId: bpId,
        metadata: { isPausedByOwner: bp.isPausedByOwner },
        ipAddress: req.ip,
    });
    res.json({ success: true, isPausedByOwner: bp.isPausedByOwner });
}));

// ── The business's look in its portals ─────────────────────────────────────
// PUT /api/business-os/portal-look — keep the look (businessMeta.portalLook);
// DELETE goes back to the starting look. Anyone who may manage the business's
// settings may change it; every device of everyone who works there then sees
// it (GET /api/business/me carries businessMeta). An Azaman admin looking in
// is refused: a business's look is its own to choose. (In one of Azaman's own
// testing businesses the admin works as the owner and may choose it.)
function refuseAdminLook(req, res) {
    const lookingIn = isAdminLookingIn(req)
        || (req.businessContext?.isAdminImpersonation && !req.businessContext.isTestingBusiness);
    if (lookingIn) {
        res.status(403).json({ success: false, code: 'PORTAL_LOOK_ADMIN_SCOPE', message: "A business's look is its own to choose." });
        return true;
    }
    return false;
}
// Asked before the permission check, so the refusal gives this reason.
router.use('/portal-look', (req, res, next) => {
    if (!refuseAdminLook(req, res)) next();
});

router.put('/portal-look', requirePermission('settings.manage'), wrap(async (req, res) => {
    if (refuseAdminLook(req, res)) return;
    const { parsePortalLook, savePortalLook, PortalLookError } = require('../services/businessOS/portalLook');
    const prisma = getPrisma(req);
    const bpId = req.businessProfileId;
    let look;
    try {
        look = parsePortalLook(req.body?.look);
        await savePortalLook(prisma, bpId, look);
    } catch (err) {
        if (err instanceof PortalLookError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        throw err;
    }
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'PORTAL_LOOK_CHANGED',
        targetType: 'BUSINESS_PROFILE',
        targetId: bpId,
        metadata: { look },
        ipAddress: req.ip,
    });
    res.json({ success: true, look });
}));

router.delete('/portal-look', requirePermission('settings.manage'), wrap(async (req, res) => {
    if (refuseAdminLook(req, res)) return;
    const { clearPortalLook, PortalLookError } = require('../services/businessOS/portalLook');
    const prisma = getPrisma(req);
    const bpId = req.businessProfileId;
    try {
        await clearPortalLook(prisma, bpId);
    } catch (err) {
        if (err instanceof PortalLookError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        throw err;
    }
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'PORTAL_LOOK_RESET',
        targetType: 'BUSINESS_PROFILE',
        targetId: bpId,
        metadata: {},
        ipAddress: req.ip,
    });
    res.json({ success: true, look: null });
}));


// ── The vertical experience the app opens the store into ───────────────────
// PUT /api/business-os/experience-vertical  body: { vertical: <category> | null }
// Chooses which of the business's own categories (primary or declared
// offering) the app opens the store as; null goes back to the category. Kept
// under businessMeta.experienceVertical; read publicly at
// GET /api/business/:bizId/experience (services/marketplace/merchantExperience).
// storefront.manage: the same right as the storefront experience settings.
router.put('/experience-vertical', requirePermission('storefront.manage'), wrap(async (req, res) => {
    const {
        parseVerticalRequest, saveExperienceVertical, MerchantExperienceError,
    } = require('../services/marketplace/merchantExperience');
    const prisma = getPrisma(req);
    const bpId = req.businessProfileId;
    let vertical;
    let experience;
    try {
        vertical = parseVerticalRequest(req.body);
        experience = await saveExperienceVertical(prisma, bpId, vertical);
    } catch (err) {
        if (err instanceof MerchantExperienceError) {
            return res.status(err.status).json({ success: false, code: err.code, message: err.message });
        }
        throw err;
    }
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: vertical === null ? 'EXPERIENCE_VERTICAL_CLEARED' : 'EXPERIENCE_VERTICAL_SET',
        targetType: 'BUSINESS_PROFILE',
        targetId: bpId,
        metadata: { vertical },
        ipAddress: req.ip,
    });
    res.json({ success: true, ...experience });
}));

// ── MODULE 06: UNIVERSAL BOOKING, ORDERS & INVOICING ────────────────────────

// ── Tax Presets ──────────────────────────────────────────────────────────────

// GET /api/business-os/tax-presets — list tax presets for the business
router.get('/tax-presets', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const presets = await prisma.businessTaxPreset.findMany({
        where: { businessProfileId: bpId },
        orderBy: { createdAt: 'asc' },
    });
    res.json({ success: true, presets });
}));

// POST /api/business-os/tax-presets — create a tax preset
router.post('/tax-presets', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { name, type, value, isDefault } = req.body;
    if (!name || !type || value === undefined) {
        return res.status(400).json({ success: false, message: 'name, type, and value are required.' });
    }
    // If isDefault, unset other defaults
    if (isDefault) {
        await prisma.businessTaxPreset.updateMany({
            where: { businessProfileId: bpId, isDefault: true },
            data: { isDefault: false },
        });
    }
    const preset = await prisma.businessTaxPreset.create({
        data: {
            businessProfileId: bpId,
            name,
            type,
            value: parseFloat(value),
            isDefault: !!isDefault,
        },
    });
    res.status(201).json({ success: true, preset });
}));

// PATCH /api/business-os/tax-presets/:id — update a tax preset
router.patch('/tax-presets/:id', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { name, type, value, isDefault } = req.body;
    // If setting as default, unset other defaults
    if (isDefault) {
        await prisma.businessTaxPreset.updateMany({
            where: { businessProfileId: bpId, isDefault: true, id: { not: req.params.id } },
            data: { isDefault: false },
        });
    }
    const preset = await prisma.businessTaxPreset.update({
        where: { id: req.params.id },
        data: {
            ...(name && { name }),
            ...(type && { type }),
            ...(value !== undefined && { value: parseFloat(value) }),
            ...(isDefault !== undefined && { isDefault: !!isDefault }),
        },
    });
    res.json({ success: true, preset });
}));

// DELETE /api/business-os/tax-presets/:id — delete a tax preset
router.delete('/tax-presets/:id', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    await prisma.businessTaxPreset.deleteMany({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    res.json({ success: true, message: 'Tax preset deleted.' });
}));

// ── Overbooking Toggle ──────────────────────────────────────────────────────

// PATCH /api/business-os/overbooking — toggle allowOverbooking
router.patch('/overbooking', requirePermission('settings.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { allowed } = req.body;
    const bp = await prisma.businessProfile.update({
        where: { id: bpId },
        data: { allowOverbooking: !!allowed },
        select: { allowOverbooking: true },
    });
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: bp.allowOverbooking ? 'OVERBOOKING_ENABLED' : 'OVERBOOKING_DISABLED',
        targetType: 'BUSINESS_PROFILE',
        targetId: bpId,
        metadata: { allowOverbooking: bp.allowOverbooking },
        ipAddress: req.ip,
    });
    res.json({ success: true, allowOverbooking: bp.allowOverbooking });
}));

// ── Reservation Reschedule/Negotiation ──────────────────────────────────────

// POST /api/business-os/reservations/:id/propose-reschedule — owner proposes new time
router.post('/reservations/:id/propose-reschedule', requirePermission('reservations.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { proposedStartDatetime, proposedEndDatetime, message } = req.body;
    if (!proposedStartDatetime) {
        return res.status(400).json({ success: false, message: 'proposedStartDatetime is required.' });
    }
    const reservation = await prisma.reservation.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!reservation) return res.status(404).json({ success: false, message: 'Reservation not found.' });
    if (reservation.status !== 'PENDING' && reservation.status !== 'CONFIRMED') {
        return res.status(400).json({ success: false, message: 'Can only reschedule PENDING or CONFIRMED reservations.' });
    }
    // A booking paid in Azaman keeps its dates: its price, its escrow's expiry
    // and its no-show timing were fixed for them. Checked under the row lock.
    const { assertDatesMovableTx } = require('../services/stayPaymentService');
    let updated;
    try {
        updated = await prisma.$transaction(async (tx) => {
            await assertDatesMovableTx(tx, reservation.id);
            return tx.reservation.update({
                where: { id: reservation.id },
                data: {
                    proposedStartDatetime: new Date(proposedStartDatetime),
                    proposedEndDatetime: proposedEndDatetime ? new Date(proposedEndDatetime) : null,
                    counterProposeMessage: message || null,
                    counterProposedAt: new Date(),
                },
            });
        });
    } catch (err) {
        if (err && err.code === 'PAID_DATES_FIXED') return res.status(409).json({ success: false, code: err.code, message: err.message });
        throw err;
    }
    res.json({ success: true, reservation: updated });
}));

// POST /api/business-os/reservations/:id/respond-reschedule — owner responds to customer's reschedule request
router.post('/reservations/:id/respond-reschedule', requirePermission('reservations.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { accept } = req.body;
    const reservation = await prisma.reservation.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!reservation) return res.status(404).json({ success: false, message: 'Reservation not found.' });
    if (!reservation.proposedStartDatetime) {
        return res.status(400).json({ success: false, message: 'No pending reschedule proposal.' });
    }
    if (accept) {
        // Apply the proposed times. A booking paid in Azaman keeps its dates
        // (PAID_DATES_FIXED), checked under the reservation's row lock.
        const { assertDatesMovableTx } = require('../services/stayPaymentService');
        let updated;
        try {
            updated = await prisma.$transaction(async (tx) => {
                await assertDatesMovableTx(tx, reservation.id);
                return tx.reservation.update({
                    where: { id: reservation.id },
                    data: {
                        startDatetime: reservation.proposedStartDatetime,
                        endDatetime: reservation.proposedEndDatetime || reservation.endDatetime,
                        proposedStartDatetime: null,
                        proposedEndDatetime: null,
                        counterProposeMessage: null,
                        counterProposedAt: null,
                    },
                });
            });
        } catch (err) {
            if (err && err.code === 'PAID_DATES_FIXED') return res.status(409).json({ success: false, code: err.code, message: err.message });
            throw err;
        }
        res.json({ success: true, reservation: updated, action: 'accepted' });
    } else {
        // Reject the proposal
        const updated = await prisma.reservation.update({
            where: { id: req.params.id },
            data: {
                proposedStartDatetime: null,
                proposedEndDatetime: null,
                counterProposeMessage: null,
                counterProposedAt: null,
            },
        });
        res.json({ success: true, reservation: updated, action: 'rejected' });
    }
}));

// ── Slot Preview ─────────────────────────────────────────────────────────────

// GET /api/business-os/availability/slots-preview?days=7 — show available slots
router.get('/availability/slots-preview', requirePermission('reservations.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const days = parseInt(req.query.days) || 7;
    const locationId = req.query.locationId || null;

    const rules = await prisma.availabilityRule.findMany({
        where: { businessProfileId: bpId, isActive: true, ...(locationId && { locationId }) },
        orderBy: { dayOfWeek: 'asc' },
    });

    // Get existing reservations for the next N days
    const startDate = new Date();
    startDate.setHours(0, 0, 0, 0);
    const endDate = new Date(startDate);
    endDate.setDate(endDate.getDate() + days);

    const existing = await prisma.reservation.findMany({
        where: {
            businessProfileId: bpId,
            status: { in: ['PENDING', 'CONFIRMED'] },
            startDatetime: { gte: startDate, lt: endDate },
            ...(locationId && { locationId }),
        },
        select: { startDatetime: true, endDatetime: true, partySize: true },
    });

    // Compute open slots per day based on rules
    const slots = [];
    const dayNames = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
    for (let d = 0; d < days; d++) {
        const date = new Date(startDate);
        date.setDate(date.getDate() + d);
        const dayOfWeek = dayNames[date.getDay()];
        // AvailabilityRule.dayOfWeek is a list of day numbers (0 = Sunday ..
        // 6 = Saturday; empty = every day). It used to be compared with the
        // day's name, so no day was ever open.
        const dayRules = rules.filter(r => !Array.isArray(r.dayOfWeek) || r.dayOfWeek.length === 0 || r.dayOfWeek.includes(date.getDay()));
        const daySlot = {
            date: date.toISOString().slice(0, 10),
            dayName: dayOfWeek.charAt(0) + dayOfWeek.slice(1).toLowerCase(),
            open: dayRules.length > 0,
            windows: dayRules.map(r => ({
                startTime: r.startTime,
                endTime: r.endTime,
                booked: existing.filter(e => {
                    const eDate = new Date(e.startDatetime).toISOString().slice(0, 10);
                    return eDate === date.toISOString().slice(0, 10);
                }).length,
            })),
        };
        slots.push(daySlot);
    }

    res.json({ success: true, slots, allowOverbooking: true });
}));

// ── Bulk Order Operations ───────────────────────────────────────────────────

// POST /api/business-os/orders/bulk-status — bulk update order status
router.post('/orders/bulk-status', requirePermission('orders.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { orderIds, status } = req.body;
    if (!Array.isArray(orderIds) || !status) {
        return res.status(400).json({ success: false, message: 'orderIds (array) and status are required.' });
    }
    const validStatuses = ['PAID', 'DELIVERED', 'COMPLETED', 'CANCELLED'];
    if (!validStatuses.includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status.' });
    }

    // §r41 — BULK STATUS CLAIMS (final-audit: status bypass). The old
    // updateMany wrote ANY target status onto ANY current status: a REFUNDED
    // (escrow money returned) or DISPUTED order could be resurrected to
    // DELIVERED/COMPLETED, a COMPLETED order dragged back to
    // AWAITING_PAYMENT, and a bulk CANCELLED on an escrow-backed PAID order
    // left the customer's FUNDED escrow stranded with no refund. Each bulk
    // write is now a conditional claim from the LEGAL pre-states only —
    // escrow-owned statuses (DISPUTED/REFUNDED, set by escrow authority)
    // and terminal states can never be overwritten here.
    const BULK_ALLOWED_FROM = {
        PAID: ['AWAITING_PAYMENT'],
        DELIVERED: ['PAID'],
        COMPLETED: ['PAID', 'DELIVERED'],
        CANCELLED: ['AWAITING_PAYMENT', 'PAID', 'DELIVERED'],
    };
    const allowedFrom = BULK_ALLOWED_FROM[status];
    const bulkWhere = {
        id: { in: orderIds },
        businessProfileId: bpId,
        status: { in: allowedFrom },
    };
    // Escrow-backed orders move only through the escrow: paid by the buyer's
    // funding, handed over by markDelivered (which checks the payment is
    // held and starts the buyer's window), completed by release, cancelled
    // through the canonical refund path (POST /orders/:id/refund). A bulk
    // write would mark an unpaid order PAID, start the release clock with
    // no notice to the buyer, or say COMPLETED over an unreleased escrow.
    bulkWhere.escrowId = null;

    const updateData = { status };
    if (status === 'DELIVERED') updateData.deliveredAt = new Date();
    if (status === 'COMPLETED') updateData.completedAt = new Date();
    if (status === 'CANCELLED') updateData.cancelledAt = new Date();

    const [eligible, result] = await prisma.$transaction([
        prisma.businessOrder.count({ where: { id: { in: orderIds }, businessProfileId: bpId } }),
        prisma.businessOrder.updateMany({ where: bulkWhere, data: updateData }),
    ]);
    const skipped = eligible - result.count;
    if (result.count === 0 && eligible > 0) {
        return res.status(409).json({
            success: false,
            message: 'No order is in a state that allows this transition (escrow-owned, terminal or mismatched statuses are never bulk-overwritten).' +
                (status === 'CANCELLED' ? ' Escrow-backed orders must be cancelled via the refund path.' : ''),
            skipped,
        });
    }

    // Store rewards: a paid order may earn a voucher, a cancelled one takes back
    // what only it earned. Run for the orders now in the requested status (one
    // already there was handled before, and the keys make a repeat do nothing).
    // Fail-soft: a rewards problem never changes this response.
    if (result.count > 0 && ['PAID', 'DELIVERED', 'COMPLETED', 'CANCELLED'].includes(status)) {
        try {
            const hooks = require('../services/storeRewards/orderHooks');
            const moved = await prisma.businessOrder.findMany({ where: { id: { in: orderIds }, businessProfileId: bpId, status, escrowId: null }, select: { id: true }, take: 500 });
            for (const m of moved) {
                if (status === 'CANCELLED') await hooks.afterOrderReversed(prisma, m.id);
                else await hooks.afterOrderPaid(prisma, m.id);
            }
        } catch (err) {
            logger.warn({ err: err && err.message }, '[storeRewards] bulk-status hook failed');
        }
    }

    // Audit log
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'BULK_ORDER_STATUS_UPDATE',
        targetType: 'BUSINESS_ORDER',
        targetId: orderIds.join(','),
        metadata: { status, count: result.count, skipped },
        ipAddress: req.ip,
    });

    res.json({ success: true, updated: result.count, skipped });
}));

// ── Order Refund/Dispute ─────────────────────────────────────────────────────

// POST /api/business-os/orders/:id/refund — initiate refund through escrow dispute
router.post('/orders/:id/refund', requirePermission('orders.refund'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { reason } = req.body;
    if (!reason) {
        return res.status(400).json({ success: false, message: 'A reason is required for refunds.' });
    }
    const order = await prisma.businessOrder.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
        include: { escrow: true },
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    if (!order.escrow) {
        return res.status(400).json({ success: false, message: 'No escrow linked to this order. Cannot process refund.' });
    }
    if (order.escrow.status === 'REFUNDED' || order.escrow.status === 'DISPUTED') {
        return res.status(400).json({ success: false, message: 'Escrow already ' + order.escrow.status.toLowerCase() + '.' });
    }
    // §r41 — REFUND VIA ESCROW AUTHORITY (final-audit: refund route).
    // Two defects fixed here:
    // 1. The dispute was raised WITHOUT raisedById, so raiseDispute's
    //    participant validation could never pass — the route always failed
    //    with 'Only a participant can dispute this escrow.' The dispute is
    //    now raised BY the business (the escrow payee participant,
    //    businessProfile.userId), whichever authorized operator clicks.
    // 2. The old trailing write unconditionally set the order CANCELLED.
    //    That raced the escrow-driven order status (updateOrderStatusFromEscrow
    //    writes DISPUTED on dispute, REFUNDED on resolution) and lied about
    //    money that had not moved. The escrow authority owns the order
    //    status from here; this route writes no order status at all.
    const escrow = require('../utils/escrow');
    const business = await prisma.businessProfile.findUnique({
        where: { id: bpId },
        select: { userId: true },
    });
    let result;
    try {
        result = await escrow.dispute(order.escrow.id, reason, business ? business.userId : req.user.id);
    } catch (err) {
        if (err && (err.message === 'ESCROW_ALREADY_DISPUTED' || err.message === 'Only a participant can dispute this escrow.')) {
            return res.status(409).json({ success: false, message: 'Refund already initiated: this escrow is already in dispute.' });
        }
        throw err;
    }

    // Audit log
    const { logBusinessAudit } = require('../utils/businessAudit');
    await logBusinessAudit(prisma, {
        businessProfileId: bpId,
        actorId: req.user.id,
        actorName: req.user.username,
        action: 'ORDER_REFUND_INITIATED',
        targetType: 'BUSINESS_ORDER',
        targetId: req.params.id,
        metadata: { reason, escrowId: order.escrow.id, amountUsdc: order.amountUsdc.toString() },
        ipAddress: req.ip,
    });

    res.json({ success: true, escrow: result, orderRef: order.orderRef });
}));

// ── Invoice Stats ────────────────────────────────────────────────────────────

// GET /api/business-os/invoices/stats — invoice dashboard stats
router.get('/invoices/stats', requirePermission('invoices.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    // No business: say so, never zeros that read as "no invoices".
    if (!bpId) return res.status(404).json({ success: false, message: 'No business found for this account.' });
    const [draft, sent, paid, voided, totalRevenue, totalRevenueGhs] = await Promise.all([
        prisma.businessInvoice.count({ where: { businessProfileId: bpId, status: 'DRAFT' } }),
        prisma.businessInvoice.count({ where: { businessProfileId: bpId, status: 'SENT' } }),
        prisma.businessInvoice.count({ where: { businessProfileId: bpId, status: 'PAID' } }),
        // §r41 — ENUM FIX (final-audit: stats enum). This counted 'VOID' but
        // the InvoiceStatus enum (and voidInvoice) use 'VOIDED', so the
        // dashboard's voided count was structurally always 0.
        prisma.businessInvoice.count({ where: { businessProfileId: bpId, status: 'VOIDED' } }),
        prisma.businessInvoice.aggregate({
            where: { businessProfileId: bpId, status: 'PAID' },
            _sum: { billTotalUsdc: true },
        }),
        // A cedi invoice (currency 'GHS') keeps its money in the *Ghs
        // columns with the *Usdc columns at zero, so the USDC total never
        // counted it and there was no cedi figure at all.
        prisma.businessInvoice.aggregate({
            where: { businessProfileId: bpId, status: 'PAID', currency: 'GHS' },
            _sum: { billTotalGhs: true },
        }),
    ]);
    res.json({
        success: true,
        stats: {
            draft, sent, paid, voided,
            totalRevenueUsdc: totalRevenue._sum.billTotalUsdc?.toString() || '0',
            totalRevenueGhs: totalRevenueGhs._sum.billTotalGhs != null ? new Prisma.Decimal(totalRevenueGhs._sum.billTotalGhs).toFixed(2) : '0.00',
        },
    });
}));


// ── Recurring Invoice Endpoints (Phase 3) ────────────────────────────────────

// GET /api/business-os/invoices/recurring — list recurring invoice templates
router.get('/invoices/recurring', requirePermission('invoices.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.json({ success: true, invoices: [] });

    const invoices = await prisma.businessInvoice.findMany({
        where: { businessProfileId: bpId, isRecurring: true },
        // User has no full_name column (the select made this answer 400);
        // the recurring panel shows the customer's name, else their email.
        include: { lineItems: true, customer: { select: { id: true, email: true, username: true } } },
        orderBy: { recurringNextDate: 'asc' },
    });
    res.json({ success: true, invoices });
}));

// POST /api/business-os/invoices/:id/enable-recurring — enable recurring on an invoice
router.post('/invoices/:id/enable-recurring', requirePermission('invoices.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { id } = req.params;
    const { interval } = req.body;

    if (!['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'].includes(interval)) {
        return res.status(400).json({ success: false, message: 'Invalid interval.' });
    }

    const now = new Date();
    let nextDate = new Date(now);
    switch (interval) {
        case 'DAILY':     nextDate.setDate(now.getDate() + 1); break;
        case 'WEEKLY':    nextDate.setDate(now.getDate() + 7); break;
        case 'MONTHLY':   nextDate.setMonth(now.getMonth() + 1); break;
        case 'QUARTERLY': nextDate.setMonth(now.getMonth() + 3); break;
        case 'YEARLY':    nextDate.setFullYear(now.getFullYear() + 1); break;
    }

    const invoice = await prisma.businessInvoice.update({
        where: { id, businessProfileId: bpId },
        data: { isRecurring: true, recurringInterval: interval, recurringNextDate: nextDate },
        include: { lineItems: true },
    });
    res.json({ success: true, invoice });
}));

// POST /api/business-os/invoices/:id/disable-recurring — disable recurring
router.post('/invoices/:id/disable-recurring', requirePermission('invoices.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { id } = req.params;

    const invoice = await prisma.businessInvoice.update({
        where: { id, businessProfileId: bpId },
        data: { isRecurring: false, recurringInterval: null, recurringNextDate: null },
    });
    res.json({ success: true, invoice });
}));

// GET /api/business-os/invoices/:id/pdf — download invoice as PDF (Phase G.4)
router.get('/invoices/:id/pdf', requirePermission('invoices.view'), downloadInvoicePdf);

// POST /api/business-os/invoices/process-recurring — auto-generate due recurring invoices
router.post('/invoices/process-recurring', requirePermission('invoices.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const now = new Date();

    const dueTemplates = await prisma.businessInvoice.findMany({
        where: {
            businessProfileId: bpId,
            isRecurring: true,
            recurringNextDate: { lte: now },
            status: { in: ['PAID', 'SENT'] },
        },
        include: { lineItems: true, taxLines: true },
    });

    const created = [];
    for (const template of dueTemplates) {
        const newRef = await newBillNumber((ref) => prisma.businessInvoice.findUnique({ where: { invoiceRef: ref } }), { now });

        // The copy carries the template's money as it is stored. A tax line
        // is { name, type, value, computedAmount(, computedAmountGhs) }: the
        // copy wrote `label` and `amount`, which BusinessInvoiceTaxLine does
        // not have, so a template with taxes could not be processed. A cedi
        // template (currency 'GHS') keeps its money in the *Ghs columns with
        // the *Usdc columns at zero; the copy took only the USDC figures and
        // came out as a zero-value invoice in no currency.
        const newInvoice = await prisma.businessInvoice.create({
            data: {
                businessProfileId: template.businessProfileId,
                locationId: template.locationId,
                tableId: null,
                customerId: template.customerId,
                invoiceRef: newRef,
                status: 'DRAFT',
                currency: template.currency,
                subtotalGhs: template.subtotalGhs,
                taxTotalGhs: template.taxTotalGhs,
                billTotalGhs: template.billTotalGhs,
                subtotalUsdc: template.subtotalUsdc,
                taxTotalUsdc: template.taxTotalUsdc,
                billTotalUsdc: template.billTotalUsdc,
                businessNote: template.businessNote,
                recurringParentId: template.id,
                lineItems: {
                    create: template.lineItems.map(li => ({
                        description: li.description,
                        quantity: li.quantity,
                        unitPriceGhs: li.unitPriceGhs,
                        lineTotalGhs: li.lineTotalGhs,
                        unitPrice: li.unitPrice,
                        lineTotal: li.lineTotal,
                    })),
                },
                taxLines: {
                    create: template.taxLines.map(tl => ({
                        name: tl.name,
                        type: tl.type,
                        value: tl.value,
                        computedAmountGhs: tl.computedAmountGhs,
                        computedAmount: tl.computedAmount,
                    })),
                },
            },
        });

        let nextDate = new Date(now);
        switch (template.recurringInterval) {
            case 'DAILY':     nextDate.setDate(now.getDate() + 1); break;
            case 'WEEKLY':    nextDate.setDate(now.getDate() + 7); break;
            case 'MONTHLY':   nextDate.setMonth(now.getMonth() + 1); break;
            case 'QUARTERLY': nextDate.setMonth(now.getMonth() + 3); break;
            case 'YEARLY':    nextDate.setFullYear(now.getFullYear() + 1); break;
        }

        await prisma.businessInvoice.update({
            where: { id: template.id },
            data: { recurringNextDate: nextDate },
        });

        created.push({ id: newInvoice.id, ref: newRef });
    }

    res.json({ success: true, generated: created.length, invoices: created });
}));

// ── Booking Dashboard ────────────────────────────────────────────────────────

// GET /api/business-os/booking/dashboard — unified booking stats
router.get('/booking/dashboard', requirePermission('reservations.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.json({ success: true, stats: { totalOrders: 0, pending: 0, confirmed: 0, completed: 0, cancelled: 0, revenueUsdc: '0', revenueGhs: '0.00' }, overbookingAllowed: false });

    // An order waits as AWAITING_PAYMENT and is accepted (funded, to be
    // fulfilled) as PAID (BusinessOrderStatus). The counts asked for PENDING
    // and CONFIRMED, which the enum does not have, so the route answered 400.
    const [totalOrders, pending, confirmed, completed, cancelled, revenueAgg, revenueGhsAgg, bp] = await Promise.all([
        prisma.businessOrder.count({ where: { businessProfileId: bpId } }),
        prisma.businessOrder.count({ where: { businessProfileId: bpId, status: 'AWAITING_PAYMENT' } }),
        prisma.businessOrder.count({ where: { businessProfileId: bpId, status: 'PAID' } }),
        prisma.businessOrder.count({ where: { businessProfileId: bpId, status: 'COMPLETED' } }),
        prisma.businessOrder.count({ where: { businessProfileId: bpId, status: 'CANCELLED' } }),
        prisma.businessOrder.aggregate({ where: { businessProfileId: bpId, status: 'COMPLETED' }, _sum: { amountUsdc: true } }),
        // Cedi orders carry their money in amountGhs and none in amountUsdc,
        // so the USDC sum left them out: they get their own figure, never
        // added to the USDC one.
        prisma.businessOrder.aggregate({ where: { businessProfileId: bpId, status: 'COMPLETED', currency: 'GHS' }, _sum: { amountGhs: true } }),
        prisma.businessProfile.findFirst({ where: { id: bpId }, select: { allowOverbooking: true } }),
    ]);

    res.json({
        success: true,
        stats: {
            totalOrders, pending, confirmed, completed, cancelled,
            revenueUsdc: (revenueAgg._sum?.amountUsdc || 0).toString(),
            revenueGhs: new Prisma.Decimal(String(revenueGhsAgg._sum?.amountGhs ?? 0)).toFixed(2),
        },
        overbookingAllowed: bp?.allowOverbooking || false,
    });
}));

// GET /api/business-os/dashboard/at-risk — aggregates urgent items across all verticals
router.get('/dashboard/at-risk', requirePermission('analytics.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.json({ success: true, items: [] });

    const now = new Date();
    const fourHoursAgo = new Date(now.getTime() - 4 * 60 * 60 * 1000);
    const thirtyMinAgo = new Date(now.getTime() - 30 * 60 * 1000);
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);

    const items = [];

    // Each alert's `link` is a page of the business portal, by the portal's
    // own address (its route list: src/App.jsx in AZM-businessPortal). An
    // address the portal does not have sends the reader back to its home page.

    // 1. Overdue housekeeping tasks (>4h, not done). Done is COMPLETED, or
    // INSPECTED once checked. This asked for "not 'DONE'", a status
    // HousekeepingStatus does not have; Prisma refused it, the catch below
    // swallowed that, and the alert never appeared.
    try {
        const overdueHousekeeping = await prisma.hotelHousekeepingTask.findMany({
            where: { businessProfileId: bpId, status: { notIn: ['COMPLETED', 'INSPECTED'] }, createdAt: { lt: fourHoursAgo } },
            select: { id: true, taskType: true, priority: true, createdAt: true, roomId: true },
            take: 5,
        });
        for (const t of overdueHousekeeping) {
            items.push({
                type: 'HOUSEKEEPING_OVERDUE',
                severity: t.priority <= 2 ? 'urgent' : 'warning',
                title: `Overdue housekeeping: ${t.taskType}`,
                subtitle: `Room ${t.roomId?.slice(-6) || 'N/A'} — pending ${Math.round((now - t.createdAt) / 60000)}min`,
                link: '/hotel-housekeeping',
                createdAt: t.createdAt,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 2. Kitchen tickets aging (>30min, still new/preparing)
    try {
        const agingTickets = await prisma.kitchenOrder.findMany({
            where: { businessProfileId: bpId, status: { in: ['NEW', 'PREPARING'] }, sentAt: { lt: thirtyMinAgo } },
            select: { id: true, ticketNumber: true, tableNumber: true, sentAt: true },
            take: 5,
        });
        for (const t of agingTickets) {
            items.push({
                type: 'KITCHEN_AGING',
                severity: 'urgent',
                title: `Kitchen ticket #${t.ticketNumber} aging`,
                subtitle: `${t.tableNumber || 'Takeout'} — ${Math.round((now - t.sentAt) / 60000)}min in kitchen`,
                link: '/restaurant-kitchen',
                createdAt: t.sentAt,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 3. Vehicles overdue for maintenance
    try {
        const overdueMaintenance = await prisma.vehicleMaintenance.findMany({
            where: { businessProfileId: bpId, status: 'SCHEDULED', scheduledDate: { lt: now } },
            select: { id: true, vehicleId: true, type: true, description: true, scheduledDate: true },
            take: 5,
        });
        for (const m of overdueMaintenance) {
            items.push({
                type: 'VEHICLE_MAINTENANCE',
                severity: 'warning',
                title: `Vehicle maintenance overdue`,
                subtitle: `${m.type}: ${m.description?.slice(0, 60) || 'Scheduled service'}`,
                link: '/transit-fleet',
                createdAt: m.scheduledDate,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 4. Pending shift swaps
    try {
        const pendingSwaps = await prisma.shiftSwap.findMany({
            where: { businessProfileId: bpId, status: 'PENDING' },
            select: { id: true, reason: true, requestedAt: true },
            take: 5,
        });
        for (const s of pendingSwaps) {
            items.push({
                type: 'SHIFT_SWAP_PENDING',
                severity: 'warning',
                title: 'Pending shift swap request',
                subtitle: s.reason?.slice(0, 60) || 'Awaiting response',
                link: '/scheduling',
                createdAt: s.requestedAt,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 5. Pending time-off requests. This list is open to analytics.view, so a
    // request's reason (often medical or family) is shown only to someone who
    // decides time off (shifts.approve_timeoff, or the owner / full access);
    // anyone else sees the start date instead and the reason is not read.
    try {
        const perms = Array.isArray(req.resolvedPermissions) ? req.resolvedPermissions : [];
        const mayReadReason = perms.includes('*') || perms.includes('shifts.approve_timeoff');
        const pendingTimeOff = await prisma.timeOffRequest.findMany({
            where: { businessProfileId: bpId, status: 'PENDING' },
            select: { id: true, type: true, startDate: true, isEmergency: true, ...(mayReadReason ? { reason: true } : {}) },
            take: 5,
        });
        for (const t of pendingTimeOff) {
            items.push({
                type: 'TIME_OFF_PENDING',
                severity: t.isEmergency ? 'urgent' : 'warning',
                title: `${t.isEmergency ? 'Emergency ' : ''}Time-off request: ${t.type}`,
                subtitle: (mayReadReason && t.reason?.slice(0, 60)) || `Starting ${t.startDate.toLocaleDateString()}`,
                link: '/time-off',
                createdAt: t.startDate,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 6. Unread negative reviews (rating <= 2, no response)
    try {
        const negativeReviews = await prisma.businessReview.findMany({
            where: { businessProfileId: bpId, rating: { lte: 2 }, businessResponse: null },
            select: { id: true, rating: true, comment: true, createdAt: true },
            take: 5,
        });
        for (const r of negativeReviews) {
            items.push({
                type: 'NEGATIVE_REVIEW',
                severity: 'urgent',
                title: `${r.rating}-star review unanswered`,
                subtitle: r.comment?.slice(0, 60) || 'No comment provided',
                link: '/reviews',
                createdAt: r.createdAt,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 7. Pending reservations needing action (>2h old)
    try {
        const staleReservations = await prisma.reservation.findMany({
            where: { businessProfileId: bpId, status: 'PENDING', createdAt: { lt: twoHoursAgo } },
            select: { id: true, reservationRef: true, partySize: true, startDatetime: true, createdAt: true },
            take: 5,
        });
        for (const r of staleReservations) {
            items.push({
                type: 'RESERVATION_PENDING',
                severity: 'warning',
                title: `Reservation ${r.reservationRef} awaiting confirmation`,
                subtitle: `Party of ${r.partySize} — ${Math.round((now - r.createdAt) / 3600000)}h waiting`,
                link: '/reservations',
                createdAt: r.createdAt,
            });
        }
    } catch (e) { /* model may not exist */ }

    // 8. Low stock inventory items
    try {
        const lowStock = await prisma.inventoryItem.findMany({
            where: { businessProfileId: bpId, isActive: true, currentStock: { lte: prisma.inventoryItem.fields.minimumStock } },
            select: { id: true, name: true, currentStock: true, minimumStock: true, unit: true },
            take: 5,
        });
        for (const i of lowStock) {
            items.push({
                type: 'LOW_STOCK',
                severity: i.currentStock <= 0 ? 'urgent' : 'warning',
                title: `Low stock: ${i.name}`,
                subtitle: `${i.currentStock} ${i.unit} left (min: ${i.minimumStock})`,
                link: '/restaurant-inventory',
                createdAt: now,
            });
        }
    } catch (e) { /* model may not exist */ }

    // Sort: urgent first, then by createdAt (oldest first)
    items.sort((a, b) => {
        if (a.severity === 'urgent' && b.severity !== 'urgent') return -1;
        if (a.severity !== 'urgent' && b.severity === 'urgent') return 1;
        return new Date(a.createdAt) - new Date(b.createdAt);
    });

    res.json({ success: true, items });
}));

// GET /api/business-os/dashboard/employee-stats — aggregated employee KPIs for the dashboard
router.get('/dashboard/employee-stats', requirePermission('analytics.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    // No business: say so, never zeros that read as "no staff, no payroll".
    if (!bpId) return res.status(404).json({ success: false, message: 'No business found for this account.' });

    const now = new Date();
    // A payroll period is its month, "YYYY-MM" (PayrollRecord.period).
    const thisPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // These used to ask for BusinessEmployee.isActive, PayrollRecord
    // .netAmountUsdc / .periodStart and payroll status PAID, none of which
    // exist, and each .catch turned the failure into 0, so the dashboard
    // showed no staff and no payroll. Now they use the real fields, and a
    // failing count fails the route (500 with a message) instead of a zero.
    const [totalEmployees, activeShifts, pendingTimeOff, payrollRecords] = await Promise.all([
        prisma.businessEmployee.count({ where: { businessProfileId: bpId, status: 'ACTIVE' } }),
        // On duty now: clocked in (on time or late), as the team-on-duty list counts.
        prisma.shift.findMany({
            where: { businessProfileId: bpId, status: { in: ['CLOCKED_IN', 'LATE'] } },
            select: { id: true },
        }),
        prisma.timeOffRequest.count({ where: { businessProfileId: bpId, status: 'PENDING' } }),
        // This month's payroll that has been paid (PROCESSED).
        prisma.payrollRecord.findMany({
            where: { businessProfileId: bpId, status: 'PROCESSED', period: thisPeriod },
            select: { netAmount: true },
        }),
    ]).catch((err) => {
        throw Object.assign(new Error(`The staff figures could not be counted: ${err.message}`), { statusCode: 500 });
    });

    // r39/P1 — exact Decimal aggregation (no float accumulate), with a
    // Number() display mirror for the toFixed(2) report string only.
    const monthlyPayroll = payrollRecords.reduce(
        (sum, r) => sum.plus(new Prisma.Decimal(r.netAmount ?? 0)),
        new Prisma.Decimal(0)
    );

    res.json({
        success: true,
        stats: {
            totalEmployees,
            activeShifts: activeShifts.length,
            pendingTimeOff,
            monthlyPayroll: monthlyPayroll.toFixed(2),
        },
    });
}));


// ── Phase 2: Kiosk PIN Auth (Section 2.4) ────────────────────────────────────
// POST /api/business-os/kiosk/pin-auth — scoped PIN auth for clock-in/out only
// r34/E — KIOSK AUTHORITY. The kiosk credential is the employee PIN, never
// the employeeId. This endpoint now:
//   • resolves the business from the CALLER's authenticated context
//     (owner/employee/admin-impersonation) — the body's businessProfileId is
//     only accepted if it MATCHES that resolution, so one business can never
//     probe another business's PIN space;
//   • enforces a failed-PIN attempt ceiling (per business, see
//     utils/kioskPinGuard.js);
//   • issues the REAL scoped capability (services/businessOS/
//     kioskCapability.js — a 5-minute JWT bound to employeeId/userId/
//     businessProfileId). The frontend previously had to "enforce the
//     scope" itself against a plain payload; the scope is now a signed,
//     server-verifiable token that clock-in/out verify server-side.
router.post('/kiosk/pin-auth', wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(403).json({ success: false, message: 'No business context for this account' });
    const { pinCode, businessProfileId, locationId } = req.body;
    if (!pinCode) {
        return res.status(400).json({ success: false, message: 'PIN required' });
    }
    // A caller-supplied business id may never WIDEN the scope: if present it
    // must agree with the authenticated context, otherwise the request is
    // rejected without revealing whether the business exists.
    if (businessProfileId !== undefined && businessProfileId !== null && String(businessProfileId) !== String(bpId)) {
        return res.status(403).json({ success: false, message: 'Kiosk PIN auth is only valid for your own business' });
    }

    const kioskPinGuard = require('../utils/kioskPinGuard');
    try {
        kioskPinGuard.assertNotLocked(bpId, 'pin-auth');
    } catch (err) {
        return res.status(err.statusCode || 429).json({ success: false, message: err.message });
    }

    // Find employees with a PIN for THIS business only.
    const bcrypt = require('bcryptjs');
    const employees = await prisma.businessEmployee.findMany({
        where: { businessProfileId: bpId, status: 'ACTIVE', pinCode: { not: null } },
        select: { id: true, pinCode: true, userId: true, role: true, title: true, department: true },
    });

    let matched = null;
    for (const emp of employees) {
        if (await bcrypt.compare(pinCode, emp.pinCode)) {
            matched = emp;
            break;
        }
    }

    if (!matched) {
        kioskPinGuard.recordFailure(bpId, 'pin-auth');
        return res.status(401).json({ success: false, message: 'Invalid PIN' });
    }
    kioskPinGuard.recordSuccess(bpId, 'pin-auth');

    // The real scoped credential: a short-lived server-signed capability
    // bound to this employee + business, verifiable by clock-in/out.
    const { signCapability } = require('../services/businessOS/kioskCapability');
    const kioskToken = signCapability({
        employeeId: matched.id,
        userId: matched.userId,
        businessProfileId: bpId,
        locationId: locationId || null,
    });

    // Legacy fields kept for wire compatibility; the kioskToken is the
    // authoritative credential for the subsequent clock-in/out calls.
    res.json({
        success: true,
        employee: {
            id: matched.id,
            userId: matched.userId,
            role: matched.role,
            title: matched.title,
            department: matched.department,
        },
        kioskToken,
        scope: 'kiosk_clock_only',
        businessProfileId: bpId,
        locationId: locationId || null,
    });
}));

// GET /api/business-os/reservation-stats — reservation + order summary
router.get('/reservation-stats', requirePermission('reservations.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.json({ success: true, stats: { pendingRes: 0, confirmedRes: 0, checkedInRes: 0, todayCheckins: 0, activeOrders: 0, pendingOrders: 0 } });

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const [pendingRes, confirmedRes, checkedInRes, todayCheckins, activeOrders, pendingOrders] = await Promise.all([
        prisma.reservation.count({ where: { businessProfileId: bpId, status: 'PENDING' } }),
        prisma.reservation.count({ where: { businessProfileId: bpId, status: 'CONFIRMED' } }),
        prisma.reservation.count({ where: { businessProfileId: bpId, status: 'CHECKED_IN' } }),
        prisma.reservation.count({
            where: {
                businessProfileId: bpId,
                status: { in: ['CONFIRMED', 'CHECKED_IN'] },
                startDatetime: { gte: today, lt: tomorrow },
            },
        }),
        prisma.businessOrder.count({ where: { businessProfileId: bpId, status: { in: ['PAID', 'DELIVERED'] } } }),
        prisma.businessOrder.count({ where: { businessProfileId: bpId, status: 'AWAITING_PAYMENT' } }),
    ]);

    res.json({
        success: true,
        stats: { pendingRes, confirmedRes, checkedInRes, todayCheckins, activeOrders, pendingOrders },
    });
}));

// POST /api/business-os/kiosk/clock-in — clock in using PIN auth
// r34/E — AUTHORITY CONTRACT. Previously this route accepted a bare
// employeeId from any authenticated caller: any user could clock in ANY
// employee of ANY business. Now:
//   • employeeId is NOT a credential — the request must carry the PIN proof
//     itself (pinCode verified against THAT employee) or the scoped
//     kioskToken issued by /kiosk/pin-auth (a 5-minute server-signed
//     capability bound to employeeId/userId/businessProfileId);
//   • the target employee must be an ACTIVE employee of the CALLER's
//     effective business (foreign business employees are 404s);
//   • the mutation is serialized per-employee by locking the
//     BusinessEmployee row inside the transaction, so two concurrent
//     clock-ins converge on ONE open shift instead of duplicating state;
//   • every shift read/write carries the businessProfileId predicate.
router.post('/kiosk/clock-in', wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(403).json({ success: false, message: 'No business context for this account' });
    const { employeeId, locationId, pinCode, kioskToken } = req.body;
    if (!employeeId) return res.status(400).json({ success: false, message: 'Employee ID required' });

    // ── Credential proof: PIN or scoped capability token ──
    const { verifyCapability } = require('../services/businessOS/kioskCapability');
    const kioskPinGuard = require('../utils/kioskPinGuard');
    let capability = null;
    if (kioskToken) {
        try {
            capability = verifyCapability(kioskToken);
        } catch (err) {
            return res.status(401).json({ success: false, message: err.message });
        }
        if (String(capability.employeeId) !== String(employeeId)) {
            return res.status(401).json({ success: false, message: 'Kiosk authorization does not belong to this employee' });
        }
        if (String(capability.businessProfileId) !== String(bpId)) {
            return res.status(401).json({ success: false, message: 'Kiosk authorization does not belong to this business' });
        }
    }
    if (!capability && !pinCode) {
        return res.status(401).json({ success: false, message: 'PIN required — employeeId alone is not a credential' });
    }

    // ── Tenant scope + PIN verification (outside the lock: bcrypt is slow) ──
    const emp = await prisma.businessEmployee.findFirst({
        where: { id: employeeId, businessProfileId: bpId, status: 'ACTIVE' },
        select: { id: true, userId: true, pinCode: true },
    });
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });

    if (capability) {
        if (String(emp.userId) !== String(capability.userId)) {
            return res.status(401).json({ success: false, message: 'Kiosk authorization does not belong to this employee' });
        }
    } else {
        try {
            kioskPinGuard.assertNotLocked(bpId, employeeId);
        } catch (err) {
            return res.status(err.statusCode || 429).json({ success: false, message: err.message });
        }
        const bcrypt = require('bcryptjs');
        if (!emp.pinCode || !(await bcrypt.compare(String(pinCode), emp.pinCode))) {
            kioskPinGuard.recordFailure(bpId, employeeId);
            return res.status(401).json({ success: false, message: 'Invalid PIN' });
        }
        kioskPinGuard.recordSuccess(bpId, employeeId);
    }

    // ── Serialized mutation: employee row lock, then claim checks ──
    const now = new Date();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const result = await prisma.$transaction(async (tx) => {
        // Per-employee serialization: concurrent kiosk clock-ins for this
        // employee queue here; the predicate carries the tenant scope, so a
        // foreign employee never even locks.
        const locked = await tx.$queryRaw`SELECT id FROM "BusinessEmployee" WHERE id = ${employeeId} AND "businessProfileId" = ${bpId} FOR UPDATE`;
        if (locked.length === 0) throw new Error('Employee not found');

        // One active shift per employee, ever — not just today. (r34: the
        // ShiftStatus enum is SCHEDULED/CLOCKED_IN/LATE/CLOCKED_OUT/NO_SHOW —
        // the pre-r34 'OPEN'/'COMPLETED' literals never existed in the enum,
        // so those handlers failed Prisma validation on every call.)
        const existing = await tx.shift.findFirst({
            where: { employeeId, businessProfileId: bpId, status: { in: ['CLOCKED_IN', 'LATE'] }, clockInTime: { not: null }, clockOutTime: null },
        });
        if (existing) return { shift: existing, message: 'Already clocked in — one open shift per employee', duplicate: true };

        // Claim today's SCHEDULED shift with a conditional updateMany: only
        // one racer can turn the SCHEDULED→OPEN transition.
        const scheduled = await tx.shift.findFirst({
            where: { employeeId, businessProfileId: bpId, shiftDate: { gte: today, lt: tomorrow }, status: 'SCHEDULED' },
        });
        if (scheduled) {
            const isLate = now > new Date(scheduled.startTime.getTime() + 5 * 60 * 1000);
            const lateMinutes = isLate ? Math.floor((now - scheduled.startTime) / 60000) : 0;
            const claim = await tx.shift.updateMany({
                where: { id: scheduled.id, businessProfileId: bpId, status: 'SCHEDULED' },
                data: { status: isLate ? 'LATE' : 'CLOCKED_IN', clockInTime: now, isLate, lateMinutes },
            });
            if (claim.count === 1) {
                const shift = await tx.shift.findUnique({ where: { id: scheduled.id } });
                return { shift, message: isLate ? 'Clocked in (late)' : 'Clocked in' };
            }
            // Lost the claim race (impossible under the row lock, kept as a
            // defense in depth): fall through to the open-shift re-read above.
        }

        // No scheduled shift — ad-hoc clock-in, still under the lock.
        const endTime = new Date(now);
        endTime.setHours(endTime.getHours() + 8); // default 8hr shift
        const adHocShift = await tx.shift.create({
            data: {
                businessProfileId: bpId,
                employeeId,
                userId: emp.userId,
                locationId: locationId || null,
                shiftDate: now,
                startTime: now,
                endTime,
                status: 'CLOCKED_IN',
                clockInTime: now,
                notes: 'Ad-hoc kiosk clock-in',
            },
        });
        return { shift: adHocShift, message: 'Clocked in (ad-hoc)' };
    }, { timeout: 10000 });

    res.json({ success: true, shift: result.shift, message: result.message });
}));

// POST /api/business-os/kiosk/clock-out — clock out using PIN auth
// r34/E — same credential contract as clock-in (PIN or scoped capability;
// employeeId alone is never a credential), plus:
//   • the shift claim is a conditional updateMany on { id, OPEN,
//     clockOutTime: null } under the employee row lock — two concurrent
//     clock-outs can never double-complete a shift or double-increment the
//     employee's statistics (the stat update only runs for the claim
//     winner, inside the same transaction);
//   • the shift search carries the businessProfileId predicate, so only
//     THIS business's employee's own open shift can ever be targeted.
router.post('/kiosk/clock-out', wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(403).json({ success: false, message: 'No business context for this account' });
    const { employeeId, pinCode, kioskToken } = req.body;
    if (!employeeId) return res.status(400).json({ success: false, message: 'Employee ID required' });

    const { verifyCapability } = require('../services/businessOS/kioskCapability');
    const kioskPinGuard = require('../utils/kioskPinGuard');
    let capability = null;
    if (kioskToken) {
        try {
            capability = verifyCapability(kioskToken);
        } catch (err) {
            return res.status(401).json({ success: false, message: err.message });
        }
        if (String(capability.employeeId) !== String(employeeId)) {
            return res.status(401).json({ success: false, message: 'Kiosk authorization does not belong to this employee' });
        }
        if (String(capability.businessProfileId) !== String(bpId)) {
            return res.status(401).json({ success: false, message: 'Kiosk authorization does not belong to this business' });
        }
    }
    if (!capability && !pinCode) {
        return res.status(401).json({ success: false, message: 'PIN required — employeeId alone is not a credential' });
    }

    const emp = await prisma.businessEmployee.findFirst({
        where: { id: employeeId, businessProfileId: bpId, status: 'ACTIVE' },
        select: { id: true, userId: true, pinCode: true },
    });
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });

    if (capability) {
        if (String(emp.userId) !== String(capability.userId)) {
            return res.status(401).json({ success: false, message: 'Kiosk authorization does not belong to this employee' });
        }
    } else {
        try {
            kioskPinGuard.assertNotLocked(bpId, employeeId);
        } catch (err) {
            return res.status(err.statusCode || 429).json({ success: false, message: err.message });
        }
        const bcrypt = require('bcryptjs');
        if (!emp.pinCode || !(await bcrypt.compare(String(pinCode), emp.pinCode))) {
            kioskPinGuard.recordFailure(bpId, employeeId);
            return res.status(401).json({ success: false, message: 'Invalid PIN' });
        }
        kioskPinGuard.recordSuccess(bpId, employeeId);
    }

    const now = new Date();
    const updated = await prisma.$transaction(async (tx) => {
        // Serialize against concurrent clock-out/clock-in for this employee.
        const locked = await tx.$queryRaw`SELECT id FROM "BusinessEmployee" WHERE id = ${employeeId} AND "businessProfileId" = ${bpId} FOR UPDATE`;
        if (locked.length === 0) throw new Error('Employee not found');

        const shift = await tx.shift.findFirst({
            where: { employeeId, businessProfileId: bpId, status: { in: ['CLOCKED_IN', 'LATE'] }, clockInTime: { not: null }, clockOutTime: null },
            orderBy: { clockInTime: 'desc' },
        });
        if (!shift) throw Object.assign(new Error('No open shift to clock out from'), { statusCode: 404 });

        const actualMinutes = Math.floor((now - shift.clockInTime) / 60000);

        // Conditional claim: only one racer can complete the shift. A loss
        // (count 0) throws and rolls back — the stats below never run twice.
        const claim = await tx.shift.updateMany({
            where: { id: shift.id, businessProfileId: bpId, status: { in: ['CLOCKED_IN', 'LATE'] }, clockOutTime: null },
            data: { status: 'CLOCKED_OUT', clockOutTime: now, actualMinutes },
        });
        if (claim.count === 0) throw Object.assign(new Error('Shift was already clocked out'), { statusCode: 409 });

        // Employee stats increment ONLY for the claim winner, in the SAME
        // transaction: a rolled-back claim never inflates the counters.
        await tx.businessEmployee.update({
            where: { id: employeeId },
            data: {
                totalShifts: { increment: 1 },
                totalHours: { increment: actualMinutes / 60 },
            },
        });

        return { shift: await tx.shift.findUnique({ where: { id: shift.id } }), actualMinutes };
    }, { timeout: 10000 });

    res.json({ success: true, shift: updated.shift, actualMinutes: updated.actualMinutes, message: 'Clocked out' });
}));

// ── Phase 2: Cash Payment + Idempotency (Section 2.4) ────────────────────────
// POST /api/business-os/pos/order is served by routes/businessOSPosRoutes.js
// (mounted FIRST, so it shadows this file). The duplicated inline
// implementation below was dead code drifting from the canonical
// PosOrderService — r32/I removed it: it accepted ANY business's
// idempotency key (unscoped findFirst), debited AZM balance with a
// non-atomic read-modify-write, and wrote the order and its ledger entry
// outside a transaction.
router.post('/pos/cash-sale', requirePermission('orders.manage'), wrap(async (req, res) => {
    // r32/I — LEGACY CASH-SALE DELEGATION: this route previously re-implemented
    // POS settlement inline with three defects the unified PosOrderService does
    // not have: (1) the idempotency lookup was not scoped to the business, so
    // ANY business's idempotency key returned that business's order; (2) the
    // tax was taken from the client-supplied taxTotal ratio; (3) order + ledger
    // were written outside a transaction, with the ledger failure swallowed.
    // It now delegates to the canonical service (CASH path), keeping the
    // legacy request/response envelope for existing clients.
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { items, idempotencyKey, cashReceived, tipAmount, source, locationId, tableId, customerId } = req.body;

    const { PosOrderService, applyPosErrorResponse, isPosOrderError } = require('../services/businessOS/posOrderService');
    let result;
    try {
        result = await new PosOrderService(prisma).createOrder({
            businessProfileId: bpId,
            actorId: req.user.id,
            items,
            paymentMethod: 'CASH',
            cashGiven: cashReceived,
            idempotencyKey,
            tipAmount,
            source: source || 'POS_CASH_SALE',
            locationId,
            tableId,
            customerId,
        });
    } catch (err) {
        // WP-POS-C0 — this legacy alias delegates to the same settlement
        // authority, so it must answer with the same typed contract instead of
        // flattening the refusal into the generic 400 below.
        if (isPosOrderError(err)) return applyPosErrorResponse(res, err);
        throw err;
    }

    // The service decides every figure and its currency; this alias only
    // keeps the legacy envelope. Money values are exact decimal strings in
    // `currency` — never re-derived here from the order's cash columns, which
    // carry no currency of their own.
    const payload = {
        success: true,
        order: result.order,
        duplicate: result.duplicate,
        currency: result.currency,
        computedSubtotal: result.computedSubtotal,
        computedTax: result.computedTax,
        computedGrand: result.computedGrand,
        change: result.change,
        taxLines: result.taxLines,
        lines: result.lines,
    };
    if (result.duplicate) payload.message = 'Duplicate (idempotent)';
    res.status(result.duplicate ? 200 : 201).json(payload);
}));

// POST /api/business-os/pos/cash-close-tab — close a dine-in tab with cash
// r35/P0 — ATOMIC CASH CLOSE. The legacy inline implementation ran its
// idempotency lookup without business scope, closed the tab with an unguarded
// update (concurrent closes double-posted the ledger), wrote the ledger
// entry outside the transaction, and swallowed ledger failures (PAID tab,
// missing financial record). The route now delegates to the canonical
// DineInCashCloseService: one serializable transaction covers the
// idempotency claim, the OPEN -> PAID CAS transition, and the ledger entry.
// Totals are re-derived from durable tab items; tax comes from the business's
// default tax preset (the invoice/POS machinery) instead of a hardcoded 5%.
// The legacy response envelope is preserved.
router.post('/pos/cash-close-tab', requirePermission('orders.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { tabId, cashReceived, tipAmount, idempotencyKey, currency } = req.body;
    if (!tabId) return res.status(400).json({ success: false, message: 'Tab ID required' });

    const { DineInCashCloseService } = require('../services/businessOS/dineInCashCloseService');
    try {
        const result = await new DineInCashCloseService(prisma).closeTab({
            businessProfileId: bpId,
            actorId: req.user.id,
            tabId,
            cashReceived,
            tipAmount,
            idempotencyKey,
            // Explicit at the boundary: a Ghana till closes in cedis. Omitted keeps
            // the legacy behaviour for callers that have not opted in.
            currency,
        });
        const payload = {
            success: true,
            tab: result.tab,
            currency: result.currency,
            subtotal: result.subtotal,
            taxTotal: result.taxTotal,
            grandTotal: result.grandTotal,
            change: result.change,
            // Each default tax preset, applied or not (a replay does not carry them).
            ...(result.taxLines ? { taxLines: result.taxLines } : {}),
        };
        if (result.duplicate) payload.message = 'Duplicate (idempotent)';
        res.json(payload);
    } catch (err) {
        const statusByCode = {
            INVALID_INPUT: 400,
            INSUFFICIENT_CASH: 400,
            TAB_NOT_FOUND: 404,
            TAB_ALREADY_CLOSED: 409,
            IDEMPOTENCY_KEY_FOREIGN: 409,
            IDEMPOTENCY_KEY_CONFLICT: 409,
            CURRENCY_MISMATCH: 409,
            GHS_PRICE_UNAVAILABLE: 422,
        };
        const status = statusByCode[err.code] || 400;
        if (status >= 500) logger.error({ err }, '[pos/cash-close-tab]');
        res.status(status).json({ success: false, code: err.code || undefined, message: err.message });
    }
}));

// ── Phase 2: Employee PIN Management (Section 2.4) ──────────────────────────
// POST /api/business-os/employees/:id/set-pin — set or update kiosk PIN
router.post('/employees/:id/set-pin', protect, protectActive, requirePermission('employees.update'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { pinCode } = req.body;
    if (!pinCode || pinCode.length < 4 || pinCode.length > 8) {
        return res.status(400).json({ success: false, message: 'PIN must be 4-8 digits' });
    }

    const emp = await prisma.businessEmployee.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
    // A PIN clocks you in as that person: set one only for people within
    // your own rights (your own PIN is fine).
    if (emp.userId !== req.user.id) {
        require('../services/businessOS/employeeService').assertMayManage(emp, { id: req.user.id, permissions: req.resolvedPermissions || [] }, 'Setting this PIN');
    }

    const bcrypt = require('bcryptjs');
    const hashedPin = await bcrypt.hash(pinCode, 10);

    await prisma.businessEmployee.update({
        where: { id: emp.id },
        data: { pinCode: hashedPin },
    });

    res.json({ success: true, message: 'PIN set successfully' });
}));

// DELETE /api/business-os/employees/:id/pin — remove kiosk PIN
router.delete('/employees/:id/pin', protect, protectActive, requirePermission('employees.update'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);

    const emp = await prisma.businessEmployee.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
    if (emp.userId !== req.user.id) {
        require('../services/businessOS/employeeService').assertMayManage(emp, { id: req.user.id, permissions: req.resolvedPermissions || [] }, 'Removing this PIN');
    }

    await prisma.businessEmployee.update({
        where: { id: emp.id },
        data: { pinCode: null },
    });

    res.json({ success: true, message: 'PIN removed' });
}));


// ── Phase 2: In-Portal Messaging (Section 3) ────────────────────────────────
// Reuses the existing Conversation/Message models with a new BUSINESS type.
// BusinessConversation links a conversation to a business profile.

// GET /api/business-os/messages/conversations — list conversations for this business
router.get('/messages/conversations', wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const userId = req.user.id;

    const conversations = await prisma.businessConversation.findMany({
        where: {
            businessProfileId: bpId,
            OR: [{ participantAId: userId }, { participantBId: userId }],
        },
        include: {
            participantA: { select: { id: true, username: true, profilePictureUrl: true } },
            participantB: { select: { id: true, username: true, profilePictureUrl: true } },
        },
        orderBy: { lastMessageAt: 'desc' },
    });

    res.json({ success: true, conversations });
}));

// POST /api/business-os/messages/conversations — start a new conversation with a staff member
router.post('/messages/conversations', wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { recipientUserId } = req.body;
    if (!recipientUserId) return res.status(400).json({ success: false, message: 'Recipient required' });

    // Verify recipient is an employee of this business
    const employee = await prisma.businessEmployee.findFirst({
        where: { businessProfileId: bpId, userId: parseInt(recipientUserId), status: 'ACTIVE' },
    });
    if (!employee && parseInt(recipientUserId) !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Recipient must be an active employee' });
    }

    // r36: canonical thread lookup + race-safe creation. The read/create pair
    // is serialized per business with the same BusinessProfile row lock the
    // direct-message rail uses, so two concurrent creates converge on one
    // conversation. Staff↔staff threads are tagged channel=INTERNAL (the
    // customer-support partial unique index does not apply to them).
    const recipientId = parseInt(recipientUserId);
    const outcome = await prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe('SELECT "id" FROM "BusinessProfile" WHERE "id" = $1 FOR UPDATE', bpId);

        const existing = await tx.businessConversation.findFirst({
            where: {
                businessProfileId: bpId,
                channel: 'INTERNAL',
                OR: [
                    { participantAId: req.user.id, participantBId: recipientId },
                    { participantAId: recipientId, participantBId: req.user.id },
                ],
            },
            orderBy: { createdAt: 'asc' },
            include: {
                participantA: { select: { id: true, username: true, profilePictureUrl: true } },
                participantB: { select: { id: true, username: true, profilePictureUrl: true } },
            },
        });
        if (existing) return { conv: existing, created: false };

        const conversation = await tx.conversation.create({ data: { type: 'BUSINESS' } });
        return {
            conv: await tx.businessConversation.create({
                data: {
                    businessProfileId: bpId,
                    conversationId: conversation.id,
                    participantAId: req.user.id,
                    participantBId: recipientId,
                    createdBy: req.user.id,
                    channel: 'INTERNAL',
                },
                include: {
                    participantA: { select: { id: true, username: true, profilePictureUrl: true } },
                    participantB: { select: { id: true, username: true, profilePictureUrl: true } },
                },
            }),
            created: true,
        };
    });

    if (!outcome.created) return res.json({ success: true, conversation: outcome.conv, message: 'Already exists' });
    res.status(201).json({ success: true, conversation: outcome.conv });
}));

// GET /api/business-os/messages/:conversationId — get messages for a conversation
router.get('/messages/:conversationId', wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { conversationId } = req.params;

    // Verify this conversation belongs to this business
    const bizConv = await prisma.businessConversation.findFirst({
        where: { conversationId, businessProfileId: bpId,
            OR: [{ participantAId: req.user.id }, { participantBId: req.user.id }],
        },
    });
    if (!bizConv) return res.status(404).json({ success: false, message: 'Conversation not found' });

    const messages = await prisma.message.findMany({
        where: { conversationId },
        orderBy: { createdAt: 'asc' },
        take: 100,
    });

    const other = bizConv.participantAId === req.user.id ? bizConv.participantBId : bizConv.participantAId;
    const own = await withOwnStars(prisma, 'trade', req.user.id, messages);
    res.json({ success: true, messages: await withReadMarks(prisma, req.user.id, other, own) });
}));

// POST /api/business-os/messages/:conversationId/send — send a message
router.post('/messages/:conversationId/send', refuseStickers, wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { conversationId } = req.params;
    const { content } = req.body;
    if (!content || !content.trim()) return res.status(400).json({ success: false, message: 'Message content required' });

    // Verify ownership
    const bizConv = await prisma.businessConversation.findFirst({
        where: { conversationId, businessProfileId: bpId,
            OR: [{ participantAId: req.user.id }, { participantBId: req.user.id }],
        },
    });
    if (!bizConv) return res.status(404).json({ success: false, message: 'Conversation not found' });

    // The customer is participantB. A block ends a coach operator's chat with
    // a passenger here too.
    if (bizConv.channel === 'CUSTOMER_SUPPORT') {
        try {
            await require('../services/businessOS/businessDirectMessageService').assertRiderNotBlocked(prisma, {
                businessProfileId: bpId, riderId: bizConv.participantBId, staffId: req.user.id,
            });
        } catch (err) {
            if (!userBlocks.isCannotContact(err)) throw err;
            return userBlocks.refuse(res);
        }
    }

    const message = await prisma.message.create({
        data: {
            conversationId,
            senderId: req.user.id,
            messageType: 'TEXT',
            content: content.trim(),
        },
    });

    // Update conversation preview
    await prisma.businessConversation.update({
        where: { id: bizConv.id },
        data: {
            lastMessageAt: new Date(),
            lastMessagePreview: content.trim().substring(0, 200),
        },
    });

    // Emit socket events to both participants for real-time updates
    const io = req.app.get('socketio');
    if (io) {
        const msgPayload = {
            conversationId,
            message: { id: message.id, text: message.content, createdAt: message.createdAt, senderId: message.senderId, senderType: 'business' },
        };
        if (bizConv.participantAId !== req.user.id) {
            io.to(`user_${bizConv.participantAId}`).emit('biz_new_message', msgPayload);
        }
        if (bizConv.participantBId !== req.user.id) {
            io.to(`user_${bizConv.participantBId}`).emit('biz_new_message', msgPayload);
        }
    }

    res.status(201).json({ success: true, message });
}));


// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 07 — Finance/Ledger extended routes
// ═══════════════════════════════════════════════════════════════════════════════

// ── Ledger: dashboard stats ──────────────────────────────────────────────────
// Alias that matches what FinanceV2 calls
router.get('/finance/dashboard', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const stats = await svc.ledgerService.getDashboardStats(bpId);
    res.json({ data: stats });
}));

// ── Ledger: P&L with prior-period comparison ─────────────────────────────────
router.get('/finance/pl', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const { startDate, endDate } = req.query;
    const [current, prior] = await Promise.all([
        svc.ledgerService.getProfitLoss(bpId, { startDate, endDate }),
        startDate && endDate ? (async () => {
            const ms = new Date(endDate) - new Date(startDate);
            const priorEnd = new Date(new Date(startDate) - 1).toISOString();
            const priorStart = new Date(new Date(startDate) - ms).toISOString();
            return svc.ledgerService.getProfitLoss(bpId, { startDate: priorStart, endDate: priorEnd });
        })() : Promise.resolve(null),
    ]);
    res.json({ data: { current, prior } });
}));

// ── Ledger: cash flow ─────────────────────────────────────────────────────────
router.get('/finance/cashflow', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const cf = await svc.ledgerService.getCashFlow(bpId, req.query);
    res.json({ data: cf });
}));

// ── Ledger: expense list ──────────────────────────────────────────────────────
router.get('/finance/expenses', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const exp = await svc.ledgerService.getExpenseBreakdown(bpId, req.query);
    res.json({ data: exp });
}));

// ── Escrow: held funds total ──────────────────────────────────────────────────
router.get('/finance/escrow-held', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    // The business's money held in escrow until release: a SmartEscrow tied
    // to one of its orders, reservations, transit bookings or dine-in tabs,
    // funded and not yet paid out or refunded (disputed money is still held).
    // This used to read a model (`escrow`) and statuses (HELD, HOLDING,
    // PENDING_RELEASE) the schema does not have, so it answered 400 to
    // everyone. SmartEscrow keeps one currency, USDC (amountUsdc), so the
    // total is USDC.
    const { HELD_ESCROW_STATUSES } = require('../services/stayPaymentService');
    const escrows = await svc.prisma.smartEscrow.findMany({
        where: {
            status: { in: HELD_ESCROW_STATUSES },
            OR: [
                { businessOrder: { is: { businessProfileId: bpId } } },
                { reservation: { is: { businessProfileId: bpId } } },
                { transitBooking: { is: { businessProfileId: bpId } } },
                { dineInTab: { is: { businessProfileId: bpId } } },
            ],
        },
        select: { id: true, amountUsdc: true, status: true },
    });
    // r39/P1 — exact Decimal sum over DB decimals (parseFloat never here).
    const totalHeld = escrows.reduce((s, e) => s.plus(new Prisma.Decimal(e.amountUsdc ?? 0)), new Prisma.Decimal(0));
    res.json({ success: true, data: { totalHeld, escrowCount: escrows.length, escrows } });
}));

// ── Recurring Expense Templates ────────────────────────────────────────────────
router.get('/finance/recurring', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const templates = await svc.prisma.recurringExpenseTemplate.findMany({
        where: { businessProfileId: bpId },
        orderBy: { name: 'asc' },
    });
    res.json({ data: templates });
}));

router.post('/finance/recurring', requirePermission('finance.ledger.manage'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const { body, entered } = await takeCedis(svc.prisma, req.body, REPEAT_ENTRY_FIELDS);
    const { name, category, amount, description, frequency, dayOfMonth, dayOfWeek } = body;
    // Compute nextDueAt
    const now = new Date();
    let nextDueAt = new Date(now);
    if (frequency === 'MONTHLY') { nextDueAt.setDate(dayOfMonth || 1); if (nextDueAt <= now) nextDueAt.setMonth(nextDueAt.getMonth() + 1); }
    else if (frequency === 'WEEKLY') { const dow = dayOfWeek || 1; const diff = (dow + 7 - now.getDay()) % 7 || 7; nextDueAt.setDate(now.getDate() + diff); }

    const template = await svc.prisma.recurringExpenseTemplate.create({
        // r39/P1 — exact Decimal write (parseFloat would truncate beyond
        // 2^53 and binary-round the template amount).
        data: { businessProfileId: bpId, name, category, amount: amount != null ? new Prisma.Decimal(String(amount)) : undefined, description, frequency, dayOfMonth, dayOfWeek, nextDueAt },
    });
    res.json({ data: template, entered });
}));

router.patch('/finance/recurring/:id', requirePermission('finance.ledger.manage'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    // r34/A — mutation-level tenant predicate: the template must belong to
    // the caller's effective business at the UPDATE boundary itself, not
    // merely via a prior authorization read. A foreign or unknown id is
    // indistinguishable from a nonexistent one and fails closed as 404.
    const bpId = req.businessProfileId;
    const { body, entered } = await takeCedis(svc.prisma, req.body, REPEAT_ENTRY_FIELDS);
    const { name, category, amount, description, frequency, dayOfMonth, dayOfWeek, isActive } = body;
    const updated = await svc.prisma.recurringExpenseTemplate.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data: { name, category, amount: amount != null ? new Prisma.Decimal(String(amount)) : undefined, description, frequency, dayOfMonth, dayOfWeek, isActive },
    });
    if (updated.count === 0) return res.status(404).json({ message: 'Recurring expense template not found' });
    const template = await svc.prisma.recurringExpenseTemplate.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    res.json({ data: template, entered });
}));

router.delete('/finance/recurring/:id', requirePermission('finance.ledger.manage'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    // r34/A — same mutation-level tenant predicate on the delete boundary.
    const bpId = req.businessProfileId;
    const deleted = await svc.prisma.recurringExpenseTemplate.deleteMany({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (deleted.count === 0) return res.status(404).json({ message: 'Recurring expense template not found' });
    res.json({ ok: true });
}));

// ── Payroll liability summary ─────────────────────────────────────────────────
router.get('/finance/payroll-position', requirePermission('finance.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    // This used to read a model (eWARequest), a column (netPayUsdc) and a
    // status (APPROVED) the schema does not have, so it answered 400 to
    // everyone. The real models:
    //   - PayrollRecord: PENDING is prepared and not yet paid; PROCESSED is
    //     paid. There is no approval step, so nothing is ever "approved and
    //     waiting": approvedPayroll is 0.
    //   - Early wage access is paid out of the business's balance when the
    //     employee draws it (EwaService) and is taken off their next net pay.
    //     BusinessEmployee.withdrawnEarly is what has been drawn since the
    //     last payroll: the EWA float. It is already paid, so it is not owed.
    // What the business still owes is the net of its prepared, unpaid payroll.
    const [payrolls, employees] = await Promise.all([
        svc.prisma.payrollRecord.findMany({
            where: { businessProfileId: bpId, status: 'PENDING' },
            select: { netAmount: true },
        }),
        svc.prisma.businessEmployee.findMany({
            where: { businessProfileId: bpId, withdrawnEarly: { gt: 0 } },
            select: { withdrawnEarly: true },
        }),
    ]);
    // r39/P1 — exact Decimal liability aggregation (parseFloat never here).
    const pendingPayroll = payrolls
        .reduce((s, p) => s.plus(new Prisma.Decimal(p.netAmount ?? 0)), new Prisma.Decimal(0));
    const approvedPayroll = new Prisma.Decimal(0);
    const ewaFloat = employees
        .reduce((s, e) => s.plus(new Prisma.Decimal(e.withdrawnEarly ?? 0)), new Prisma.Decimal(0));
    const totalLiability = pendingPayroll.plus(approvedPayroll);
    res.json({ data: { pendingPayroll, approvedPayroll, ewaFloat, totalLiability } });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 08 — Marketing: Promotions + Reviews response + Followers broadcast
// ═══════════════════════════════════════════════════════════════════════════════

// ── Promotions CRUD ───────────────────────────────────────────────────────────
router.get('/marketing/promotions', requirePermission(['marketing.view', 'marketing.promotions.manage']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const promos = await svc.prisma.businessPromotion.findMany({
        where: { businessProfileId: bpId },
        orderBy: { createdAt: 'desc' },
    });
    res.json({ data: promos });
}));

router.post('/marketing/promotions', requirePermission(['marketing.publish', 'marketing.promotions.manage']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    // Only whitelisted, validated fields are written (services/promotionService):
    // a client can never set businessProfileId, usageCount or anything else.
    const promotionService = require('../services/promotionService');
    let data;
    try {
        data = promotionService.promotionWriteData(req.body);
        await promotionService.assertPromotionReferences(svc.prisma, { businessProfileId: bpId, data });
    } catch (err) {
        if (!(err instanceof promotionService.PromotionError)) throw err;
        return res.status(err.status).json({ code: err.code, message: err.message });
    }
    const promo = await svc.prisma.businessPromotion.create({
        data: { ...data, businessProfileId: bpId },
    });
    res.json({ data: promo });
}));

router.patch('/marketing/promotions/:id', requirePermission(['marketing.publish', 'marketing.promotions.manage']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    // r34/B — the permission proves the caller may manage promotions in their
    // effective business; the RESOURCE boundary must still hold. The update
    // is a conditional mutation on { id, businessProfileId }, and only
    // whitelisted, validated fields can change (services/promotionService) —
    // a caller-supplied businessProfileId or usageCount can never ride it.
    const bpId = req.businessProfileId;
    const promotionService = require('../services/promotionService');
    const existing = await svc.prisma.businessPromotion.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    if (!existing) return res.status(404).json({ message: 'Promotion not found' });
    let data;
    try {
        data = promotionService.promotionWriteData(req.body, { partial: true, existing });
        await promotionService.assertPromotionReferences(svc.prisma, {
            businessProfileId: bpId,
            // A code only clashes if this promotion will be active with it.
            data: { ...data, code: (data.isActive ?? existing.isActive) ? (data.code !== undefined ? data.code : existing.code) : null },
            excludeId: existing.id,
        });
    } catch (err) {
        if (!(err instanceof promotionService.PromotionError)) throw err;
        return res.status(err.status).json({ code: err.code, message: err.message });
    }
    const updated = await svc.prisma.businessPromotion.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data,
    });
    if (updated.count === 0) return res.status(404).json({ message: 'Promotion not found' });
    const promo = await svc.prisma.businessPromotion.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    res.json({ data: promo });
}));

router.delete('/marketing/promotions/:id', requirePermission(['marketing.publish', 'marketing.promotions.manage']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    // Soft-delete: deactivate instead of hard delete to preserve audit trail.
    // r34/B — the deactivation itself carries the tenant predicate; a
    // foreign business's promotion is never readable or mutable here.
    const bpId = req.businessProfileId;
    const deactivated = await svc.prisma.businessPromotion.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data: { isActive: false, endDate: new Date() },
    });
    if (deactivated.count === 0) return res.status(404).json({ message: 'Promotion not found' });
    res.json({ ok: true });
}));

// ── Reviews: the business's own list ───────────────────────────────────────────
// GET /api/business-os/marketing/reviews?rating=1..5&source=order|invoice|reservation|transit&cursor=
// The portal's Reviews page. Anyone who reads or answers reviews for the
// business: marketing.view, reviews.view or reviews.respond.
const REVIEW_SOURCES = { order: 'ORDER', invoice: 'INVOICE', reservation: 'RESERVATION', transit: 'TRANSIT' };
router.get('/marketing/reviews', requirePermission(['marketing.view', 'reviews.view', 'reviews.respond']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = req.businessProfileId;
    const where = { businessProfileId: bpId };
    if (req.query.rating !== undefined && req.query.rating !== 'all') {
        const rating = Number(req.query.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, message: 'Rating must be 1 to 5.' });
        }
        where.rating = rating;
    }
    if (req.query.source !== undefined && req.query.source !== 'all') {
        const sourceType = REVIEW_SOURCES[String(req.query.source).toLowerCase()];
        if (!sourceType) return res.status(400).json({ success: false, message: 'Unknown review source.' });
        where.sourceType = sourceType;
    }
    const take = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : null;
    const rows = await prisma.businessReview.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: take + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: {
            reviewer: { select: { username: true, displayName: true, azamanId: true } },
            location: { select: { label: true } },
        },
    });
    const hasMore = rows.length > take;
    const reviews = rows.slice(0, take).map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        photoUrls: r.photoUrls || [],
        createdAt: r.createdAt,
        source: r.sourceType ? String(r.sourceType).toLowerCase() : null,
        // Every review is tied to a completed order, paid invoice, stay or trip.
        verified: Boolean(r.orderId || r.invoiceId || r.reservationId || r.transitBookingId),
        hasOrderRef: Boolean(r.orderId || r.invoiceId),
        customerName: (r.reviewer && (r.reviewer.displayName || r.reviewer.username)) || null,
        customerAzamanId: (r.reviewer && r.reviewer.azamanId) || null,
        location: (r.location && r.location.label) || null,
        ownerResponse: r.businessResponse || null,
        ownerResponseAt: r.businessResponseAt || null,
    }));
    res.json({ success: true, reviews, hasMore, nextCursor: hasMore ? reviews[reviews.length - 1].id : null });
}));

// ── Reviews: owner respond ─────────────────────────────────────────────────────
router.post('/marketing/reviews/:id/respond', requirePermission(['marketing.publish', 'reviews.respond']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    // r34/B — the response write is a conditional mutation on
    // { id, businessProfileId }: a business can only ever answer reviews OF
    // ITS OWN PROFILE. A foreign review id is not found and not revealed.
    const bpId = req.businessProfileId;
    const { response } = req.body;
    if (!response?.trim()) return res.status(400).json({ message: 'Response text required' });
    const updated = await svc.prisma.businessReview.updateMany({
        where: { id: req.params.id, businessProfileId: bpId },
        data: { businessResponse: response.trim(), businessResponseAt: new Date() },
    });
    if (updated.count === 0) return res.status(404).json({ message: 'Review not found' });
    const review = await svc.prisma.businessReview.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
    });
    res.json({ data: review });
}));

// ── Reviews: flag/dispute ──────────────────────────────────────────────────────
router.post('/marketing/reviews/:id/flag', requirePermission(['marketing.publish', 'reviews.respond']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const { reason } = req.body;
    const bpId = req.businessProfileId;
    // A business reports only reviews of itself. Any review id was accepted,
    // so a business could file reports against other businesses' reviews.
    const ownReview = await svc.prisma.businessReview.findFirst({
        where: { id: req.params.id, businessProfileId: bpId },
        select: { id: true },
    });
    if (!ownReview) return res.status(404).json({ success: false, message: 'Review not found.' });
    // Write an audit log entry for admin review
    const { audit } = require('../utils/audit');
    await audit(svc.prisma, {
        actorId: req.user?.id || null,
        actorName: req.user?.username || null,
        action: 'REVIEW_FLAGGED',
        targetType: 'BUSINESS_REVIEW',
        targetId: req.params.id,
        metadata: { businessProfileId: bpId, reason },
        ipAddress: req.ip,
    });
    res.json({ ok: true, message: 'Review flagged for admin review' });
}));

// ── Followers broadcast ────────────────────────────────────────────────────────
// Where a broadcast is recorded. Both routes used BusinessNotification type
// 'BROADCAST', which BizNotifType does not have, so history and send answered
// 400 and no broadcast was ever sent or stored. The schema is not changed
// here: a broadcast is recorded as an AuditLog row (action
// FOLLOWERS_BROADCAST, target this business; title, message and recipient
// count in metadata), written before anything is sent. History reads those
// rows, so it lists exactly the broadcasts that were sent.
const BROADCAST_ACTION = 'FOLLOWERS_BROADCAST';
const broadcastRecords = (bpId) => ({ action: BROADCAST_ACTION, targetType: 'BUSINESS', targetId: String(bpId) });

// GET /api/business-os/marketing/broadcast/history — list past broadcasts
router.get('/marketing/broadcast/history', requirePermission(['marketing.view', 'followers.broadcast']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const [broadcasts, total] = await Promise.all([
        svc.prisma.auditLog.findMany({
            where: broadcastRecords(bpId),
            orderBy: { createdAt: 'desc' },
            skip,
            take: limit,
            select: { id: true, metadata: true, createdAt: true },
        }),
        svc.prisma.auditLog.count({ where: broadcastRecords(bpId) }),
    ]);

    res.json({
        success: true,
        broadcasts: broadcasts.map(b => ({
            id: b.id,
            title: b.metadata?.title ?? null,
            message: b.metadata?.message ?? '',
            recipientCount: b.metadata?.recipientCount || 0,
            sentAt: b.createdAt,
        })),
        total,
        page,
        totalPages: Math.ceil(total / limit),
    });
}));

// A broadcast reaches every follower: its title and message are capped.
const BROADCAST_TITLE_MAX = 120;
const BROADCAST_MESSAGE_MAX = 1000;
const BROADCASTS_PER_WEEK = 3;

router.post('/marketing/broadcast', requirePermission(['marketing.publish', 'followers.broadcast']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const { message, title } = req.body || {};
    if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ message: 'Message required' });
    if (message.length > BROADCAST_MESSAGE_MAX) {
        return res.status(400).json({ message: `Message is too long (at most ${BROADCAST_MESSAGE_MAX} characters).` });
    }
    if (title != null && (typeof title !== 'string' || title.length > BROADCAST_TITLE_MAX)) {
        return res.status(400).json({ message: `Title must be text of at most ${BROADCAST_TITLE_MAX} characters.` });
    }

    // Get all followers (a follower is BusinessFollower.customerId; there is
    // no userId column).
    const followers = await svc.prisma.businessFollower.findMany({
        where: { businessProfileId: bpId },
        select: { customerId: true },
    });

    // Rate limit: max 3 broadcasts per 7 days. The count and the record are
    // one step under a row lock on the business: counted and recorded
    // separately, parallel requests all counted the same number and all
    // went out. A second broadcast of the same business waits here for the
    // first to commit, then counts it. Record first; if it cannot be
    // recorded nothing is sent.
    const { audit: recordBroadcast } = require('../utils/audit');
    const weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
    const recorded = await svc.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM "BusinessProfile" WHERE "id" = ${bpId} FOR UPDATE`;
        const recentCount = await tx.auditLog.count({
            where: { ...broadcastRecords(bpId), createdAt: { gte: weekAgo } },
        });
        if (recentCount >= BROADCASTS_PER_WEEK) return false;
        await recordBroadcast(tx, {
            actorId: req.user?.id || null,
            actorName: req.user?.username || null,
            action: BROADCAST_ACTION,
            targetType: 'BUSINESS',
            targetId: String(bpId),
            metadata: { businessProfileId: bpId, title: title || 'Update from your business', message, recipientCount: followers.length },
            ipAddress: req.ip,
        }, { throwOnError: true });
        return true;
    });
    if (!recorded) return res.status(429).json({ message: 'Broadcast limit reached (3 per week). Try again later.' });

    // Emit socket events to each follower (best-effort). The socket server
    // is set on the app as 'socketio' (server.js); 'io' was never set, so no
    // follower was ever sent a broadcast.
    const io = req.app.get('socketio');
    if (io) {
        followers.forEach(f => io.to(`user_${f.customerId}`).emit('business_broadcast', { businessProfileId: bpId, title, message }));
    }

    res.json({ ok: true, sentTo: followers.length });
}));

// ── Follower stats ─────────────────────────────────────────────────────────────
router.get('/marketing/followers', requirePermission(['marketing.view', 'followers.broadcast']), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const [total, recent] = await Promise.all([
        svc.prisma.businessFollower.count({ where: { businessProfileId: bpId } }),
        svc.prisma.businessFollower.count({ where: { businessProfileId: bpId, createdAt: { gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } } }),
    ]);
    res.json({ data: { total, newThisMonth: recent } });
}));

// ── Analytics: customer + operational ─────────────────────────────────────────
router.get('/analytics/customer', requirePermission('analytics.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const { startDate, endDate } = req.query;
    const dateFilter = startDate && endDate ? { gte: new Date(startDate), lte: new Date(endDate) } : undefined;
    const where = { businessProfileId: bpId, ...(dateFilter ? { createdAt: dateFilter } : {}) };

    // Only orders the business was paid for count: PAID, DELIVERED and
    // COMPLETED. Unpaid, cancelled, refunded and disputed orders were counted
    // as orders and as revenue. Each currency is averaged over its own
    // orders: the USDC average (avgOrderValue) divided the USDC total by the
    // cedi orders too, whose money is in amountGhs. A NULL currency is a
    // legacy USDC order.
    const PAID_STATUSES = ['PAID', 'DELIVERED', 'COMPLETED'];
    const [orders, reviews] = await Promise.all([
        svc.prisma.businessOrder.findMany({
            where: { ...where, status: { in: PAID_STATUSES } },
            select: { customerId: true, orderRef: true, amountUsdc: true, amountGhs: true, currency: true, createdAt: true, status: true },
        }),
        svc.prisma.businessReview.findMany({ where: { businessProfileId: bpId }, select: { rating: true, createdAt: true } }),
    ]);

    // Customers are people: a till sale is nobody's, so it is an order and
    // revenue but never a customer, and never a repeat. A new one has no
    // customer (it used to be grouped under the key "null" as one very loyal
    // customer); an old one carries the cashier's id (src/lib/tillOrder.js).
    // With no named customer there is no repeat rate to state: null, not 0.
    const walkIn = (o) => o.customerId == null || isTillOrder(o);
    const customerMap = {};
    orders.forEach(o => { if (walkIn(o)) return; if (!customerMap[o.customerId]) customerMap[o.customerId] = []; customerMap[o.customerId].push(o); });
    const customerCount = Object.keys(customerMap).length;
    const repeatRate = customerCount > 0 ? Object.values(customerMap).filter(arr => arr.length > 1).length / customerCount * 100 : null;
    const walkInOrders = orders.filter(walkIn).length;
    const ghsOrders = orders.filter(o => o.currency === 'GHS');
    const usdcOrders = orders.filter(o => o.currency !== 'GHS');
    const sum = (rows, field) => rows.reduce((s, o) => s.plus(new Prisma.Decimal(String(o[field] ?? 0))), new Prisma.Decimal(0));
    const revenueUsdc = sum(usdcOrders, 'amountUsdc');
    const revenueGhs = sum(ghsOrders, 'amountGhs');
    // An average over no orders cannot be computed: null, never 0.
    const avgOrderValue = usdcOrders.length ? revenueUsdc.div(usdcOrders.length).toNumber() : null;
    const avgOrderValueGhs = ghsOrders.length ? revenueGhs.div(ghsOrders.length).toDecimalPlaces(2).toNumber() : null;
    const avgRating = reviews.reduce((s, r) => s + r.rating, 0) / Math.max(reviews.length, 1);

    res.json({ data: {
        totalOrders: orders.length,
        uniqueCustomers: customerCount,
        walkInOrders,
        repeatRate,
        avgOrderValue,
        avgOrderValueGhs,
        ordersUsdc: usdcOrders.length,
        ordersGhs: ghsOrders.length,
        revenueUsdc: revenueUsdc.toNumber(),
        revenueGhs: revenueGhs.toNumber(),
        avgRating,
        reviewCount: reviews.length,
    } });
}));

router.get('/analytics/operational', requirePermission('analytics.view'), wrap(async (req, res) => {
    const svc = getServices(req); // r34 fix — handler used svc without declaring it (ReferenceError on every call)
    const bpId = req.businessProfileId;
    const [kitchenOrders, housekeepingTasks, trips] = await Promise.all([
        svc.prisma.kitchenOrder.findMany({ where: { businessProfileId: bpId }, select: { sentAt: true, servedAt: true, status: true }, take: 500, orderBy: { sentAt: 'desc' } }),
        svc.prisma.hotelHousekeepingTask.findMany({ where: { businessProfileId: bpId }, select: { startedAt: true, completedAt: true, status: true }, take: 500, orderBy: { createdAt: 'desc' } }),
        svc.prisma.transitTrip.findMany({ where: { businessProfileId: bpId }, select: { scheduledDeparture: true, actualDeparture: true, status: true }, take: 500, orderBy: { scheduledDeparture: 'desc' } }),
    ]);

    const kitchenCompleted = kitchenOrders.filter(o => o.servedAt && o.sentAt);
    const avgKitchenMins = kitchenCompleted.reduce((s, o) => s + (new Date(o.servedAt) - new Date(o.sentAt)) / 60000, 0) / Math.max(kitchenCompleted.length, 1);

    const hkCompleted = housekeepingTasks.filter(t => t.completedAt && t.startedAt);
    const avgHkMins = hkCompleted.reduce((s, t) => s + (new Date(t.completedAt) - new Date(t.startedAt)) / 60000, 0) / Math.max(hkCompleted.length, 1);

    const tripsWithDep = trips.filter(t => t.actualDeparture && t.scheduledDeparture);
    const onTimeTrips = tripsWithDep.filter(t => new Date(t.actualDeparture) <= new Date(t.scheduledDeparture));
    const onTimeRate = tripsWithDep.length > 0 ? (onTimeTrips.length / tripsWithDep.length) * 100 : 0;

    res.json({ data: { avgKitchenMins: Math.round(avgKitchenMins), avgHousekeepingMins: Math.round(avgHkMins), onTimeTripRate: Math.round(onTimeRate), kitchenOrderCount: kitchenCompleted.length, housekeepingTaskCount: hkCompleted.length, tripCount: tripsWithDep.length } });
}));

router.get('/analytics/predictive', requirePermission('analytics.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    
    // 1. Fetch last 30 days of orders
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    
    const recentOrders = await prisma.businessOrder.findMany({
        where: { businessProfileId: bpId, createdAt: { gte: thirtyDaysAgo } },
        select: { createdAt: true, customerId: true, orderRef: true, amountUsdc: true, status: true, productId: true }
    });
    
    // Implement trailing-average algorithm for next 7 days
    const avgPerDay = recentOrders.length / 30;
    
    // Day of week profile
    const dayCounts = [0,0,0,0,0,0,0]; // Sun..Sat
    recentOrders.forEach(o => {
        dayCounts[new Date(o.createdAt).getDay()]++;
    });
    const totalWeight = dayCounts.reduce((a,b) => a+b, 0) || 1;
    
    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const forecast = [];
    for (let i = 0; i < 7; i++) {
        const date = new Date();
        date.setDate(date.getDate() + i + 1);
        const dow = date.getDay();
        const weight = (dayCounts[dow] / totalWeight) * 7;
        const forecastedOrders = Math.round(avgPerDay * weight);
        forecast.push({
            date: date.toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric' }),
            forecast: Math.max(0, forecastedOrders),
            dow: DAYS[dow]
        });
    }

    // 2. Churn Risk (customers who ordered before but not recently). A till
    // sale is nobody's (no customer, or the cashier on an old one): it is not
    // a customer at risk.
    const byCustomer = {};
    recentOrders.forEach(o => {
        if (o.customerId == null || isTillOrder(o)) return;
        if (!byCustomer[o.customerId]) byCustomer[o.customerId] = { orders: [], uid: o.customerId };
        byCustomer[o.customerId].orders.push(o);
    });
    
    const churnRisk = Object.values(byCustomer).map(({ uid, orders: ords }) => {
        if (ords.length < 2) return null;
        ords.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const gaps = [];
        for (let i = 1; i < ords.length; i++) {
            gaps.push((new Date(ords[i-1].createdAt) - new Date(ords[i].createdAt)) / 86400000);
        }
        const avgGap = gaps.reduce((a,b) => a+b, 0) / gaps.length;
        const daysSinceLast = (Date.now() - new Date(ords[0].createdAt)) / 86400000;
        const score = daysSinceLast / Math.max(avgGap, 1);
        let severity = null;
        if (score > 2.5) severity = 'high';
        else if (score > 1.5) severity = 'medium';
        if (!severity) return null;
        return { customerId: uid, score, severity, lastOrder: ords[0].createdAt };
    }).filter(Boolean).sort((a,b) => b.score - a.score);

    // 3. Inventory Alerts
    const inventory = await prisma.inventoryItem.findMany({
        where: { businessProfileId: bpId, isActive: true }
    });
    const inventoryAlerts = inventory.map(p => {
        const ratio = p.currentStock / Math.max(p.minimumStock, 1);
        let severity = ratio > 2 ? null : ratio > 1 ? 'low' : 'critical';
        return { ...p, ratio, severity };
    }).filter(p => p.severity).sort((a,b) => a.ratio - b.ratio);

    res.json({ success: true, forecast, churnRisk, inventoryAlerts });
}));

// ═══════════════════════════════════════════════════════════════════════════════
// POS OFFLINE SYNC (SECTION 2)
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/sync-outbox', requirePermission('orders.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { actions } = req.body;
    
    if (!Array.isArray(actions)) {
        return res.status(400).json({ success: false, message: 'Invalid payload: actions array required' });
    }
    
    const results = [];
    
    // Process each action synchronously to avoid race conditions and handle idempotency
    for (const action of actions) {
        const { id: idempotencyKey, type, payload, timestamp } = action;
        
        try {
            if (type === 'create_order') {
                // RETIRED, and it stays retired now that the till sells
                // again. This branch wrote a COMPLETED order (and a ledger
                // income row) from a client-supplied float total, with a
                // default customer id of 1, a client-controlled createdAt and
                // no transaction, bypassing everything /pos/order enforces:
                // confirmed cedi prices, server-computed tax, stock, and one
                // serializable transaction for the order and its ledger row.
                // The portal's offline outbox replays through /pos/order, so
                // no client relies on it. It records nothing.
                results.push({
                    id: idempotencyKey,
                    status: 'FAILED',
                    code: 'POS_SYNC_CREATE_RETIRED',
                    message: 'Offline orders replay through /api/business-os/pos/order. Nothing was recorded.',
                });
            } else if (type === 'clock_in' || type === 'clock_out') {
                // Ignore for now or implement similarly
                results.push({ id: idempotencyKey, status: 'SYNCED' });
            } else {
                results.push({ id: idempotencyKey, status: 'FAILED', message: 'Unknown action type' });
            }
        } catch (err) {
            results.push({ id: idempotencyKey, status: 'FAILED', message: err.message });
        }
    }
    
    res.json({ success: true, results });
}));

// r26/P1: a dead duplicate registration of POST /kiosk/clock-in (a PIN-based
// stub) was removed here — Express only ever dispatched the first
// registration (the real PIN-auth handler above), so the stub was unreachable
// route-level drift. The executable route-coverage inventory now rejects
// duplicate/ambiguous registrations.

// ═══════════════════════════════════════════════════════════════════════════
// BUSINESS GROUPS — multi-brand / multi-location ownership stats
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/business-os/messaging-config — get current messaging channel connections
// The three messaging reads (this one, /messaging-config/preferences and
// /messaging-stats) had no permission check and found the business by the
// caller's ownership, so staff with settings.manage and an admin looking in
// were told "not connected" and zeros. They now run the same check as the
// messaging writes (settings.manage) and read the business it resolved.
router.get("/messaging-config", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bpId = req.businessProfileId;
    if (!bpId) return res.json({ waConnected: false, smsConnected: false });

    const config = await prisma.businessMessagingConfig.findUnique({
        where: { businessProfileId: bpId },
    });

    res.json({
        waConnected: config?.waConnected || false,
        waPhoneNumber: config?.waPhoneNumber || '',
        smsConnected: config?.smsConnected || false,
        smsSenderId: config?.smsSenderId || '',
        smsProvider: config?.smsProvider || '',
        lastTestNumber: config?.lastTestNumber || '',
        lastTestAt: config?.lastTestAt || null,
    });
}));

// POST /api/business-os/messaging-config/whatsapp — connect/disconnect WhatsApp
router.post("/messaging-config/whatsapp", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bpId = req.businessProfileId || (await findOwnedBusiness(prisma, req.user.id, { select: { id: true } }))?.id;
    if (!bpId) return res.status(400).json({ success: false, message: "No business profile" });

    const { action, phoneNumber, apiKey } = req.body; // action: 'connect' | 'disconnect'

    if (action === 'disconnect') {
        await prisma.businessMessagingConfig.upsert({
            where: { businessProfileId: bpId },
            update: { waConnected: false, waApiKeyEncrypted: null },
            create: { businessProfileId: bpId, waConnected: false },
        });
        return res.json({ success: true, waConnected: false });
    }

    // Connect
    if (!phoneNumber || !apiKey) return res.status(400).json({ success: false, message: "Phone number and API key required" });

    // Simple encryption: base64 (replace with real encryption in production)
    const crypto = require('crypto');
    const encrypted = crypto.createHash('sha256').update(apiKey).digest('hex') + ':' + Buffer.from(apiKey).toString('base64');

    await prisma.businessMessagingConfig.upsert({
        where: { businessProfileId: bpId },
        update: { waConnected: true, waPhoneNumber: phoneNumber, waApiKeyEncrypted: encrypted },
        create: { businessProfileId: bpId, waConnected: true, waPhoneNumber: phoneNumber, waApiKeyEncrypted: encrypted },
    });

    res.json({ success: true, waConnected: true, waPhoneNumber: phoneNumber });
}));

// POST /api/business-os/messaging-config/sms — connect/disconnect SMS
router.post("/messaging-config/sms", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bpId = req.businessProfileId || (await findOwnedBusiness(prisma, req.user.id, { select: { id: true } }))?.id;
    if (!bpId) return res.status(400).json({ success: false, message: "No business profile" });

    const { action, apiKey, senderId, provider } = req.body;

    if (action === 'disconnect') {
        await prisma.businessMessagingConfig.upsert({
            where: { businessProfileId: bpId },
            update: { smsConnected: false, smsApiKeyEncrypted: null },
            create: { businessProfileId: bpId, smsConnected: false },
        });
        return res.json({ success: true, smsConnected: false });
    }

    if (!apiKey || !senderId) return res.status(400).json({ success: false, message: "API key and sender ID required" });

    const crypto = require('crypto');
    const encrypted = crypto.createHash('sha256').update(apiKey).digest('hex') + ':' + Buffer.from(apiKey).toString('base64');

    await prisma.businessMessagingConfig.upsert({
        where: { businessProfileId: bpId },
        update: { smsConnected: true, smsApiKeyEncrypted: encrypted, smsSenderId: senderId, smsProvider: provider || 'africas_talking' },
        create: { businessProfileId: bpId, smsConnected: true, smsApiKeyEncrypted: encrypted, smsSenderId: senderId, smsProvider: provider || 'africas_talking' },
    });

    res.json({ success: true, smsConnected: true, smsSenderId: senderId });
}));

// POST /api/business-os/messaging-config/test — send a test message
router.post("/messaging-config/test", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bpId = req.businessProfileId || (await findOwnedBusiness(prisma, req.user.id, { select: { id: true } }))?.id;
    if (!bpId) return res.status(400).json({ success: false, message: "No business profile" });

    const { phoneNumber, channel } = req.body; // channel: 'whatsapp' | 'sms'
    if (!phoneNumber) return res.status(400).json({ success: false, message: "Phone number required" });

    const config = await prisma.businessMessagingConfig.findUnique({ where: { businessProfileId: bpId } });
    if (!config) return res.status(400).json({ success: false, message: "No messaging config found" });

    const bizProfile = await prisma.businessProfile.findFirst({ where: { id: bpId }, select: { businessName: true } });
    const testMessage = `Hello from ${bizProfile?.businessName || 'Azaman Business'} — this is a test message. Your messaging channel is working!`;

    let status = 'SENT', errorMsg = null;

    try {
        if (channel === 'whatsapp' && config.waConnected) {
            // TODO: Replace with actual WhatsApp Cloud API call
            logger.info(`[MessagingTest] WhatsApp to ${phoneNumber}: "${testMessage}"`);
        } else if (channel === 'sms' && config.smsConnected) {
            // TODO: Replace with actual SMS gateway call (Africa's Talking, Twilio, etc.)
            logger.info(`[MessagingTest] SMS to ${phoneNumber}: "${testMessage}"`);
        } else {
            return res.status(400).json({ success: false, message: `Channel ${channel} is not connected` });
        }
    } catch (err) {
        status = 'FAILED';
        errorMsg = err.message;
    }

    // Log the message
    await prisma.businessMessageLog.create({
        data: {
            businessProfileId: bpId,
            channel,
            recipient: phoneNumber,
            message: testMessage,
            status,
            error: errorMsg,
            eventType: 'test',
            costGhs: channel === 'whatsapp' ? 0.035 : 0.05,
        },
    });

    // Update last test info
    await prisma.businessMessagingConfig.update({
        where: { businessProfileId: bpId },
        data: { lastTestNumber: phoneNumber, lastTestAt: new Date() },
    });

    if (status === 'FAILED') return res.status(500).json({ success: false, message: errorMsg });
    res.json({ success: true, message: `Test message sent to ${phoneNumber}` });
}));

// PATCH /api/business-os/messaging-config/preferences — update notification routing
router.patch("/messaging-config/preferences", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bpId = req.businessProfileId || (await findOwnedBusiness(prisma, req.user.id, { select: { id: true } }))?.id;
    if (!bpId) return res.status(400).json({ success: false, message: "No business profile" });

    const { preferences } = req.body; // { order_ready: { whatsapp: true, sms: false }, ... }
    if (!preferences) return res.status(400).json({ success: false, message: "Preferences required" });

    // Merge into existing notification preferences
    const existing = await prisma.businessNotificationPreference.findUnique({ where: { businessProfileId: bpId } });
    const currentPrefs = existing?.preferences || {};
    const merged = { ...currentPrefs, ...preferences };

    await prisma.businessNotificationPreference.upsert({
        where: { businessProfileId: bpId },
        update: { preferences: merged },
        create: { businessProfileId: bpId, preferences: merged },
    });

    res.json({ success: true, preferences: merged });
}));

// GET /api/business-os/messaging-config/preferences — get notification routing
router.get("/messaging-config/preferences", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bpId = req.businessProfileId;
    if (!bpId) return res.json({ preferences: {} });

    const pref = await prisma.businessNotificationPreference.findUnique({ where: { businessProfileId: bpId } });
    res.json({ preferences: pref?.preferences || {} });
}));

// GET /api/business-os/messaging-stats — this month's messaging cost breakdown
router.get("/messaging-stats", requirePermission("settings.manage"), wrap(async (req, res) => {
    const prisma = req.app.get("prisma");
    const bizProfileId = req.businessProfileId;
    if (!bizProfileId) return res.json({ whatsapp: 0, sms: 0, messages: 0 });

    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const monthStartISO = monthStart.toISOString();

    // Use real message logs for accurate stats
    const logs = await prisma.businessMessageLog.findMany({
        // (It read an undefined `businessProfileId`, so the route always threw.)
        where: { businessProfileId: bizProfileId, createdAt: { gte: monthStartISO } },
        select: { channel: true, costGhs: true, status: true },
    });

    const whatsappLogs = logs.filter(l => l.channel === 'whatsapp');
    const smsLogs = logs.filter(l => l.channel === 'sms');
    const whatsappCost = whatsappLogs.reduce((sum, l) => sum + (parseFloat(l.costGhs) || 0), 0);
    const smsCost = smsLogs.reduce((sum, l) => sum + (parseFloat(l.costGhs) || 0), 0);

    res.json({
        whatsapp: +whatsappCost.toFixed(2),
        sms: +smsCost.toFixed(2),
        messages: logs.length,
        whatsappCount: whatsappLogs.length,
        smsCount: smsLogs.length,
        failed: logs.filter(l => l.status === 'FAILED').length,
    });
}));

// GET /api/business-os/group-stats — aggregate stats across all owned businesses
router.get("/group-stats", wrap(async (req, res) => {
    const svc = getServices(req);
    const groupId = req.query.groupId || null;
    const stats = await svc.groupService.getGroupStats(req.user.id, groupId);
    res.json({ success: true, ...stats });
}));

// The employee columns an export may carry (see GET /export).
const EXPORT_EMPLOYEE_BASE = [
    'id', 'userId', 'role', 'status', 'title', 'department', 'hireDate', 'terminationDate',
    'totalShifts', 'totalHours', 'lateCount', 'noShowCount', 'rating', 'ratingCount', 'createdAt',
];
const EXPORT_EMPLOYEE_PAY = [
    'payrollType', 'salaryAmount', 'hourlyRate', 'paymentPreference', 'accruedWages', 'withdrawnEarly', 'ewaEligible',
];
const EXPORT_PAY_RIGHTS = ['payroll.view', 'payroll.process'];
function exportEmployeeSelect(permissions) {
    const perms = permissions || [];
    const pay = perms.includes('*') || EXPORT_PAY_RIGHTS.some((k) => perms.includes(k));
    const cols = pay ? EXPORT_EMPLOYEE_BASE.concat(EXPORT_EMPLOYEE_PAY) : EXPORT_EMPLOYEE_BASE;
    return Object.fromEntries(cols.map((c) => [c, true]));
}

// GET /api/business-os/export — export business data as zip (orders, invoices, reviews, employees)
// settings.manage, or finance.export. Employee pay columns go only to the owner
// or payroll staff; kiosk PINs (hashes), emergency contacts and private notes
// are never exported.
router.get('/export', requirePermission(['settings.manage', 'finance.export']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = req.businessProfileId;
    const { buildZipStream } = require('../utils/exportZip');

    // Fetch data
    const [orders, invoices, reviews, employees, products] = await Promise.all([
        prisma.businessOrder.findMany({
            where: { businessProfileId: bpId },
            orderBy: { createdAt: 'desc' },
        }),
        prisma.businessInvoice.findMany({
            where: { businessProfileId: bpId },
            orderBy: { createdAt: 'desc' },
        }),
        prisma.businessReview.findMany({
            where: { businessProfileId: bpId },
            orderBy: { createdAt: 'desc' },
        }),
        prisma.businessEmployee.findMany({
            where: { businessProfileId: bpId },
            orderBy: { createdAt: 'desc' },
            select: exportEmployeeSelect(req.resolvedPermissions),
        }),
        prisma.businessProduct.findMany({
            where: { businessProfileId: bpId },
            orderBy: { createdAt: 'desc' },
        }),
    ]);

    // Helper: convert array to CSV
    function toCSV(rows) {
        if (!rows.length) return '';
        const keys = Object.keys(rows[0]);
        const header = keys.join(',');
        const lines = rows.map(row =>
            keys.map(k => {
                const val = row[k];
                if (val === null || val === undefined) return '';
                const s = typeof val === 'object' ? JSON.stringify(val) : String(val);
                return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
            }).join(',')
        );
        return [header, ...lines].join('\n');
    }

    const manifest = JSON.stringify({
        businessId: bpId,
        businessName: req.businessProfile?.name,
        exportDate: new Date().toISOString(),
        counts: {
            orders: orders.length,
            invoices: invoices.length,
            reviews: reviews.length,
            employees: employees.length,
            products: products.length,
        },
    }, null, 2);

    // Same six documents, same names as before the archiver replacement.
    const { stream } = buildZipStream([
        { name: 'orders.csv', data: toCSV(orders) },
        { name: 'invoices.csv', data: toCSV(invoices) },
        { name: 'reviews.csv', data: toCSV(reviews) },
        { name: 'employees.csv', data: toCSV(employees) },
        { name: 'products.csv', data: toCSV(products) },
        { name: 'manifest.json', data: manifest },
    ]);

    const bizName = (req.businessProfile?.name || 'business').replace(/[^a-zA-Z0-9]/g, '_');
    const dateStr = new Date().toISOString().split('T')[0];
    const filename = `${bizName}_export_${dateStr}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    stream.on('error', () => {
        // Headers are already sent; end the response rather than hanging.
        if (!res.writableEnded) res.end();
    });
    stream.pipe(res);
}));

// ── Missing routes found by route-checker ──────────────────────────────────

// POST /api/business-os/finance/payout — record a payout request
// r36/P1 — HONEST CONTRACT: this endpoint previously called itself a payout
// processor while only writing an audit log ("for now"). It now records a
// DURABLE BusinessPayoutRequest (status REQUESTED) in one transaction with
// the audit log, and the response says exactly what happened: a request was
// recorded. No balance, ledger, settlement, or external transfer is mutated
// merely because the endpoint was called.
router.post('/finance/payout', requirePermission(['settings.manage', 'finance.payouts.manage']), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req); // r36: the helper is async — getBizProfileId never existed
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const { amount, destination } = req.body;
    const amt = typeof amount === 'string' ? Number(amount) : amount;
    if (!amt || !Number.isFinite(amt) || amt <= 0 || amt > 1e9) {
        return res.status(400).json({ success: false, message: 'Amount must be positive' });
    }
    if (!destination || typeof destination !== 'string') {
        return res.status(400).json({ success: false, message: 'Destination required' });
    }

    // The business's money goes to the OWNER's own payout destinations only.
    // (It looked the destination up among the caller's own, so a staff member
    // with settings.manage could direct a business payout to their account.)
    const business = await prisma.businessProfile.findUnique({ where: { id: bpId }, select: { userId: true } });
    if (!business || !business.userId) return res.status(404).json({ success: false, message: 'No business profile found.' });
    const dest = await prisma.payoutDestination.findFirst({
        where: { id: destination, userId: business.userId },
    });
    if (!dest) return res.status(404).json({ success: false, message: 'Payout destination not found' });

    const request = await prisma.$transaction(async (tx) => {
        // STRICT audit: the evidence row is part of the atomic request boundary
        // (a failed audit write aborts the request record too).
        const logId = await audit(tx, {
            actorId: req.user.id,
            actorName: req.user.username || null,
            action: 'PAYOUT_REQUESTED',
            targetType: 'BUSINESS_PAYOUT_REQUEST',
            targetId: bpId,
            metadata: {
                businessProfileId: bpId,
                amountUsdc: amt,
                destinationNickname: dest.nickname,
                destinationType: dest.destinationType,
            },
        }, { throwOnError: true });
        return tx.businessPayoutRequest.create({
            data: {
                businessProfileId: bpId,
                destinationId: dest.id,
                amount: amt,
                status: 'REQUESTED',
                requestLogId: logId,
                requestedById: req.user.id,
            },
        });
    });

    res.json({
        success: true,
        message: 'Payout request recorded — no transfer has been made',
        payoutId: request.id,
        status: request.status,
    });
}));

// PATCH /api/business-os/transit/vehicles/:id/status — update vehicle status
router.patch('/transit/vehicles/:id/status', requirePermission('transit.fleet.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req); // r36: async helper — getBizProfileId never existed
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });
    const { id } = req.params;
    const { status } = req.body;

    if (!status) return res.status(400).json({ success: false, message: 'Status required' });

    const vehicle = await prisma.transitVehicle.findFirst({
        where: { id, businessProfileId: bpId },
    });
    if (!vehicle) return res.status(404).json({ success: false, message: 'Vehicle not found' });

    // isActive maps to status ACTIVE/INACTIVE
    const isActive = status === 'ACTIVE' || status === 'active';
    const updated = await prisma.transitVehicle.update({
        where: { id },
        data: { isActive },
    });

    res.json({ success: true, vehicle: updated });
}));

// GET /api/business-os/transit/trips — list business transit trips
router.get('/transit/trips', requirePermission('transit.trips.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req); // r36: async helper — getBizProfileId never existed
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const trips = await prisma.transitTrip.findMany({
        where: { businessProfileId: bpId },
        orderBy: { departureAt: 'desc' },
        take: 100,
    });

    res.json(trips);
}));



// =============================================================================
// PHASE 3 RETAIL: Suppliers, Purchase Orders, Stock Counts, Barcode/SKU
// =============================================================================

// ── Suppliers ─────────────────────────────────────────────────────────────────

// GET /api/business-os/retail/suppliers
router.get('/retail/suppliers', requirePermission('retail.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const suppliers = await prisma.supplier.findMany({
        where: { businessProfileId: bpId },
        orderBy: { name: 'asc' },
    });
    res.json({ success: true, suppliers });
}));

// POST /api/business-os/retail/suppliers
router.post('/retail/suppliers', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const { name, contactName, email, phone, address, notes } = req.body;
    if (!name) return res.status(400).json({ success: false, message: 'Supplier name is required.' });

    const supplier = await prisma.supplier.create({
        data: { businessProfileId: bpId, name, contactName, email, phone, address, notes },
    });
    res.json({ success: true, supplier });
}));

// PATCH /api/business-os/retail/suppliers/:id
router.patch('/retail/suppliers/:id', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { id } = req.params;

    // Only a supplier's own details are editable. The body used to be written
    // as it came, so it could move the supplier to another business
    // (businessProfileId) or attach products and purchase orders through
    // nested writes.
    const EDITABLE = ['name', 'contactName', 'email', 'phone', 'address', 'notes', 'isActive'];
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const data = Object.fromEntries(EDITABLE.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
    if (data.name !== undefined && !String(data.name).trim()) {
        return res.status(400).json({ success: false, message: 'Supplier name is required.' });
    }

    const supplier = await prisma.supplier.update({
        where: { id, businessProfileId: bpId },
        data,
    });
    res.json({ success: true, supplier });
}));

// DELETE /api/business-os/retail/suppliers/:id
router.delete('/retail/suppliers/:id', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { id } = req.params;

    await prisma.supplier.delete({ where: { id, businessProfileId: bpId } });
    res.json({ success: true });
}));

// ── Purchase Orders ──────────────────────────────────────────────────────────

// GET /api/business-os/retail/purchase-orders
router.get('/retail/purchase-orders', requirePermission('retail.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const orders = await prisma.purchaseOrder.findMany({
        where: { businessProfileId: bpId },
        include: { supplier: true, items: true },
        orderBy: { createdAt: 'desc' },
        take: 100,
    });
    res.json({ success: true, purchaseOrders: orders });
}));

// POST /api/business-os/retail/purchase-orders
router.post('/retail/purchase-orders', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const { supplierId, items, notes, expectedDate } = req.body;
    if (!supplierId) return res.status(400).json({ success: false, message: 'Supplier is required.' });
    if (!items || !Array.isArray(items) || items.length === 0)
        return res.status(400).json({ success: false, message: 'At least one item is required.' });

    let cediOrder = null;
    if (retailCost.isCediOrder(items)) {
        try {
            cediOrder = retailCost.buildCediPurchaseOrder(items);
        } catch (err) {
            if (!(err instanceof retailCost.RetailCostError)) throw err;
            return res.status(400).json({ success: false, code: err.code, field: err.field, error: err.message, message: err.message });
        }
    }

    // r32/G: the supplier must belong to the effective business — otherwise a
    // foreign supplier id could be attached to this business's PO.
    const supplier = await prisma.supplier.findFirst({
        where: { id: supplierId, businessProfileId: bpId },
        select: { id: true },
    });
    if (!supplier) return res.status(400).json({ success: false, message: 'Supplier not found.' });

    // r32/G: every referenced product (if any) must belong to the effective
    // business — the receive step increments that product's stock.
    const productIds = [...new Set(items.map(i => i.productId).filter(Boolean))];
    if (productIds.length) {
        const owned = await prisma.businessProduct.findMany({
            where: { id: { in: productIds }, businessProfileId: bpId },
            select: { id: true },
        });
        if (owned.length !== productIds.length) {
            return res.status(400).json({ success: false, message: 'One or more products do not belong to this business.' });
        }
    }


    // Calculate totals
    // A cedi order (any line carries unitCostGhs, as the portal sends since
    // 2026-12-08): exact pesewas per line and in total, USDC columns left at 0.
    // An order with no cedi line is the older USDC shape, kept for old clients.
    const processedItems = cediOrder ? cediOrder.items : items.map(item => ({
        productId: item.productId || null,
        productName: item.productName,
        sku: item.sku || null,
        quantity: parseInt(item.quantity, 10) || 1,
        unitCost: parseFloat(item.unitCost) || 0,
        lineTotal: (parseInt(item.quantity, 10) || 1) * (parseFloat(item.unitCost) || 0),
    }));
    const totalCost = cediOrder ? 0 : processedItems.reduce((sum, item) => sum + item.lineTotal, 0);

    // r36/P1: poNumber comes from the durable per-(business, docType)
    // sequence INSIDE the creation transaction — concurrent creations get
    // distinct numbers, numbers are never reused after deletion, and the
    // composite unique index (businessProfileId, poNumber) is the backstop.
    const po = await prisma.$transaction(async (tx) => {
        const poNumber = await nextDocumentNumber(tx, bpId, 'PURCHASE_ORDER');
        return tx.purchaseOrder.create({
            data: {
                businessProfileId: bpId,
                poNumber,
                supplierId,
                status: 'SUBMITTED',
                totalCost,
                ...(cediOrder ? { totalCostGhs: cediOrder.totalCostGhs } : {}),
                notes,
                expectedDate: expectedDate ? new Date(expectedDate) : null,
                createdById: req.user.id,
                items: { create: processedItems },
            },
            include: { supplier: true, items: true },
        });
    });
    res.json({ success: true, purchaseOrder: po });
}));

// PATCH /api/business-os/retail/purchase-orders/:id (status update)
// r32/G — RECEIVE-ONCE AUTHORITY:
//   • status must be a known value and follow the transition table
//     (DRAFT/SUBMITTED → SUBMITTED/RECEIVED/CANCELLED; RECEIVED/CANCELLED
//     are TERMINAL — a PO can never leave them);
//   • the stock increment runs EXACTLY ONCE: it lives in the same
//     transaction as the status flip, and the flip is a CAS on the
//     pre-RECEIVED status, so concurrent or repeated PATCHes cannot
//     double-apply stock;
//   • the PO is resolved by { id, businessProfileId } — a foreign id is a
//     plain 404, never a Prisma error.
router.patch('/retail/purchase-orders/:id', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { id } = req.params;
    const { status, notes, expectedDate } = req.body;

    const PO_STATUS_TRANSITIONS = {
        DRAFT: ['SUBMITTED', 'RECEIVED', 'CANCELLED'],
        SUBMITTED: ['RECEIVED', 'CANCELLED'],
        RECEIVED: [],
        CANCELLED: [],
    };
    if (status !== undefined && !Object.prototype.hasOwnProperty.call(PO_STATUS_TRANSITIONS, status)) {
        return res.status(400).json({ success: false, message: `Unknown purchase order status: ${status}` });
    }

    const existing = await prisma.purchaseOrder.findFirst({
        where: { id, businessProfileId: bpId },
        select: { id: true, status: true },
    });
    if (!existing) return res.status(404).json({ success: false, message: 'Purchase order not found.' });

    if (status !== undefined && status !== existing.status) {
        const allowed = PO_STATUS_TRANSITIONS[existing.status] || [];
        if (!allowed.includes(status)) {
            return res.status(400).json({
                success: false,
                message: `Cannot move purchase order from ${existing.status} to ${status}.`,
            });
        }
    }

    const updateData = {};
    if (status !== undefined) updateData.status = status;
    if (notes !== undefined) updateData.notes = notes;
    if (expectedDate !== undefined) updateData.expectedDate = expectedDate ? new Date(expectedDate) : null;
    if (status === 'RECEIVED') updateData.receivedDate = new Date();

    const po = await prisma.$transaction(async (tx) => {
        if (status === 'RECEIVED') {
            // CAS: only the first receiver flips an open PO to RECEIVED. Open
            // only, so a receive can never overtake a cancellation that landed
            // after the check above.
            const claimed = await tx.purchaseOrder.updateMany({
                where: { id, businessProfileId: bpId, status: { in: ['DRAFT', 'SUBMITTED'] } },
                data: updateData,
            });
            if (claimed.count !== 1) {
                const now = await tx.purchaseOrder.findFirst({ where: { id, businessProfileId: bpId }, select: { status: true } });
                throw new Error(now?.status === 'CANCELLED'
                    ? 'Purchase order was cancelled. No stock was added.'
                    : 'Purchase order already received.');
            }
            const items = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: id } });
            const held = await stockMovements.lockProducts(tx, bpId, items.map((i) => i.productId));
            const received = [];
            for (const item of items) {
                const product = item.productId ? held.get(item.productId) : null;
                if (!product) continue;
                // Increment atomically, scoped to the effective business. A
                // product nobody counts (stockQty NULL) stays uncounted.
                // A line ordered in packs adds packs x units per pack.
                const units = retailCost.unitsOf(item);
                await tx.businessProduct.updateMany({
                    where: { id: item.productId, businessProfileId: bpId },
                    data: { stockQty: { increment: units } },
                });
                const before = product.stockQty;
                product.stockQty = before === null ? null : before + units;
                // `quantity` is always units here; packs say how they came.
                received.push({
                    itemId: item.id, productId: item.productId, quantity: units,
                    ...(item.unitsPerPack ? { packs: item.quantity, unitsPerPack: item.unitsPerPack } : {}),
                    before, after: product.stockQty,
                });
            }
            await stockMovements.recordStockChange(tx, 'RECEIPT', {
                businessProfileId: bpId, actor: req.user, targetId: id, ipAddress: req.ip, metadata: { lines: received },
            });
        } else {
            // Conditional on the status checked above: a cancellation or a note
            // that arrives late can never reopen or overwrite a received order,
            // whose stock would then be added a second time.
            const changed = await tx.purchaseOrder.updateMany({
                where: { id, businessProfileId: bpId, status: existing.status }, data: updateData,
            });
            if (changed.count !== 1) throw new Error('Purchase order was changed by someone else. Open it again.');
        }

        return tx.purchaseOrder.findUnique({ where: { id }, include: { supplier: true, items: true } });
    });

    res.json({ success: true, purchaseOrder: po });
}));

// ── Stock Counts ─────────────────────────────────────────────────────────────

// GET /api/business-os/retail/stock-counts
router.get('/retail/stock-counts', requirePermission('retail.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    res.json({ success: true, stockCounts: await stockCounts.listStockCounts(prisma, bpId) });
}));

// POST /api/business-os/retail/stock-counts — create a new count with all products
router.post('/retail/stock-counts', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const { notes } = req.body;

    // Get all products that have stock tracking enabled
    const products = await prisma.businessProduct.findMany({
        where: { businessProfileId: bpId, isActive: true, stockQty: { not: null } },
        select: { id: true, stockQty: true, name: true, sku: true },
    });

    // r36/P1: countNumber comes from the durable per-(business, docType)
    // sequence INSIDE the creation transaction (see PurchaseOrder).
    const stockCount = await prisma.$transaction(async (tx) => {
        const countNumber = await nextDocumentNumber(tx, bpId, 'STOCK_COUNT');
        return tx.stockCount.create({
            data: {
                businessProfileId: bpId,
                countNumber,
                status: 'OPEN',
                notes,
                createdById: req.user.id,
                items: {
                    create: products.map(p => ({
                        productId: p.id,
                        systemQty: p.stockQty || 0,
                    })),
                },
            },
            include: { items: true },
        });
    });
    res.json({ success: true, stockCount });
}));

// PATCH /api/business-os/retail/stock-counts/:id/items/:itemId — record a counted quantity.
// { countedQty, systemQty?, notes? }: systemQty is the figure the person was
// shown when counting. 409 STOCK_COUNT_CHANGED when the product no longer has
// it; send the new count with the new figure. services/businessOS/stockCountService.js.
router.patch('/retail/stock-counts/:id/items/:itemId', requirePermission('retail.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });
    const { countedQty, systemQty, notes } = req.body;
    const item = await stockCounts.recordCountLine(getPrisma(req), {
        businessProfileId: bpId, countId: req.params.id, itemId: req.params.itemId,
        countedQty, systemQty, notes, actor: req.user, ipAddress: req.ip,
    });
    res.json({ success: true, item });
}));

// POST /api/business-os/retail/stock-counts/:id/reconcile — apply the counted figures, all or none, once.
// 409 STOCK_COUNT_CHANGED when stock moved after a line was counted; the count
// stays open, and GET names the lines to count again (stockState).
router.post('/retail/stock-counts/:id/reconcile', requirePermission('retail.manage'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });
    const stockCount = await stockCounts.reconcileStockCount(getPrisma(req), {
        businessProfileId: bpId, countId: req.params.id, actor: req.user, ipAddress: req.ip,
    });
    res.json({ success: true, stockCount });
}));

// ── Stock Movements ──────────────────────────────────────────────────────────

// GET /api/business-os/retail/stock-movements?productId=&type=SALE|RECEIPT|COUNT&limit=&cursor=
// What went out and came in for this business, newest first: till and app
// sales, orders that came back, receipts, counts and corrections. No money and
// no customer. services/businessOS/stockMovementService.js.
router.get('/retail/stock-movements', requirePermission('retail.view'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });
    const { productId, type, limit, cursor } = req.query;
    const page = await stockMovements.listStockMovements(getPrisma(req), { businessProfileId: bpId, productId, type, limit, cursor });
    res.json({ success: true, ...page });
}));

// ── Reserved Stock ───────────────────────────────────────────────────────────

// GET /api/business-os/retail/reserved-stock
// { items: [{ id, stockQty, reservedQty }] }, every tracked product, both
// figures from one read. reservedQty is the units set aside for app orders
// awaiting handover; stockQty already leaves them out.
// services/businessOS/stockReservationService.js.
router.get('/retail/reserved-stock', requirePermission('retail.view'), wrap(async (req, res) => {
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });
    res.json({ success: true, items: await stockReservations.readReservedStock(getPrisma(req), { businessProfileId: bpId }) });
}));

// ── Low Stock Alert ──────────────────────────────────────────────────────────

// GET /api/business-os/retail/low-stock
// Low is judged on stockQty, what can still be sold. reservedQty (units set
// aside for orders awaiting handover) is already off it; null when unknown.
router.get('/retail/low-stock', requirePermission('retail.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    if (!bpId) return res.status(404).json({ success: false, message: 'No business profile found.' });

    const products = await prisma.businessProduct.findMany({
        where: {
            businessProfileId: bpId,
            isActive: true,
            stockQty: { not: null },
        },
        select: { id: true, name: true, sku: true, stockQty: true, lowStockThreshold: true, priceUsdc: true, imageUrls: true },
    });

    const lowStockItems = products.filter(p => (p.stockQty || 0) <= (p.lowStockThreshold || 5));
    const reservedOf = await stockReservations.reservedLookup(prisma, { businessProfileId: bpId });
    res.json({ success: true, items: lowStockItems.map((p) => ({ ...p, reservedQty: reservedOf(p) })) });
}));

// ── Product Barcode/SKU Update ────────────────────────────────────────────────

// PATCH /api/business-os/retail/products/:id/barcode
router.patch('/retail/products/:id/barcode', requirePermission('retail.manage'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { id } = req.params;
    const { sku, barcode, costPrice, costPriceGhs, stockQty, outOfStockDisplay, lowStockThreshold, supplierId } = req.body;

    // Cost is entered in cedis (exact 2dp string, 0 or more; null clears it).
    // costPrice (USDC) is still accepted from older clients and never shown.
    let costGhs;
    if (costPriceGhs !== undefined) {
        try {
            costGhs = retailCost.parseCostGhs(costPriceGhs);
        } catch (err) {
            if (!(err instanceof retailCost.RetailCostError)) throw err;
            return res.status(400).json({ success: false, code: err.code, field: err.field, error: err.message, message: err.message });
        }
    }

    // Stock tracking is per product: stockQty null = not tracked, a whole
    // number = tracked at that count. outOfStockDisplay is what the public
    // sees at zero: SHOW_SOLD_OUT (default) or HIDE.
    const stock = require('../services/productStockDisplay').cleanStockSettings({ stockQty, outOfStockDisplay });
    if (stock.error) return res.status(400).json({ success: false, code: 'INVALID_STOCK_SETTING', error: stock.error, message: stock.error });

    const updateData = { ...stock.data };
    if (sku !== undefined) updateData.sku = sku;
    if (barcode !== undefined) updateData.barcode = barcode;
    if (costPrice !== undefined) updateData.costPrice = costPrice;
    if (costPriceGhs !== undefined) updateData.costPriceGhs = costGhs;
    if (lowStockThreshold !== undefined) updateData.lowStockThreshold = lowStockThreshold;
    if (supplierId !== undefined) updateData.supplierId = supplierId;

    const write = (client) => client.businessProduct.update({
        where: { id, businessProfileId: bpId },
        data: updateData,
        select: { id: true, name: true, sku: true, barcode: true, costPrice: true, costPriceGhs: true, stockQty: true, outOfStockDisplay: true, lowStockThreshold: true, supplierId: true },
    });
    // A new figure is recorded with who typed it and what it replaced, in the
    // transaction that writes it; the same figure again is not a movement.
    const product = stock.data.stockQty === undefined ? await write(prisma) : await prisma.$transaction(async (tx) => {
        const row = (await stockMovements.lockProducts(tx, bpId, [id])).get(id);
        if (!row) {
            throw Object.assign(new Error('Product not found.'), { statusCode: 404, code: 'PRODUCT_NOT_FOUND' });
        }
        const before = row.stockQty ?? null;
        stockCounts.checkCorrection(req.body, before);
        const saved = await write(tx);
        if (before !== saved.stockQty) {
            await stockMovements.recordStockChange(tx, 'ADJUST', {
                businessProfileId: bpId, actor: req.user, targetId: bpId, ipAddress: req.ip,
                metadata: { productId: id, name: saved.name, before, after: saved.stockQty },
            });
        }
        return saved;
    });
    res.json({ success: true, product });
}));


// GET /api/business-os/retail/products/lookup?barcode=XXX or ?sku=XXX
// Quick lookup product by barcode or SKU — used by barcode scanner.
// reservedQty: units set aside for orders awaiting handover, already off
// stockQty; null when the product is not tracked or the figure is unknown.
router.get('/retail/products/lookup', requirePermission('orders.view'), wrap(async (req, res) => {
    const prisma = getPrisma(req);
    const bpId = await getBusinessProfileId(req);
    const { barcode, sku } = req.query;

    if (!barcode && !sku) return res.status(400).json({ error: 'Provide barcode or sku query param' });

    const where = { businessProfileId: bpId, isActive: true };
    if (barcode) where.barcode = barcode;
    else if (sku) where.sku = sku;

    const product = await prisma.businessProduct.findFirst({
        where,
        select: {
            id: true, name: true, priceUsdc: true, sku: true, barcode: true,
            stockQty: true, outOfStockDisplay: true, lowStockThreshold: true, costPrice: true, costPriceGhs: true,
            supplierId: true, isActive: true, isAvailable: true,
            imageUrls: true, category: true,
        },
    });

    if (!product) return res.status(404).json({ error: 'No product matches that barcode/SKU' });

    // The price the till will charge: the merchant's confirmed cedi price, as
    // an exact 2dp string, through the same resolver the sale itself uses
    // (POST /pos/order). null means the item has no eligible cedi price and the
    // till will refuse it (GHS_PRICE_UNAVAILABLE). Never derived from priceUsdc.
    const priceService = require('../services/businessPriceService');
    const resolvedGhs = await priceService.resolveEffectiveGhsPrices(prisma, [product.id]);
    const ghsRow = resolvedGhs.get(product.id);
    const priceGhs = ghsRow ? priceService.pesewasToGhsString(priceService.toPesewas(ghsRow.amountExact)) : null;

    const isLowStock = product.stockQty !== null && product.stockQty <= (product.lowStockThreshold || 5);
    const reservedOf = await stockReservations.reservedLookup(prisma, { businessProfileId: bpId, productId: product.id });
    res.json({ ...product, reservedQty: reservedOf(product), priceGhs, isLowStock });
}));

module.exports = router;
module.exports._exportEmployeeSelect = exportEmployeeSelect;
