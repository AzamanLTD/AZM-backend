// controllers/adminRbacController.js
// =============================================================================
// AZAMAN V3 — Admin RBAC, Multi-Step Approvals, Audit Log Export (Phase 4)
//
// Platform-level admin RBAC with granular permission scopes.
// Multi-step approval workflow for high-value operations (withdrawals > $10k,
// Susu payouts > $50k, vendor tier changes, user bans).
// Audit log export (CSV/JSON) for compliance.
//
// NOTE (2026-09-14 RBAC hardening):
//   • No eager PrismaClient here — every handler uses the request-scoped
//     shared instance via req.app.get('prisma').
//   • Action-specific permissions are actually enforced (creation, approval,
//     rejection, listing, audit export, Susu health) — the ADMIN_ROLES catalog
//     is no longer documentary.
//   • Non-monetary actions (USER_BAN, VENDOR_TIER_CHANGE) can never
//     auto-approve — they always require a second authorized admin.
//   • Approval/rejection writes are compare-and-swap concurrency-safe.
// NOTE (2026-09-14 catalog extension): COMPLIANCE_ADMIN now holds
//   `withdrawals.approve`. APPROVAL_TIERS declares it an eligible approver
//   for the >= $10k tiers and the >= $50k invariant requires Finance-or-
//   Compliance participation, but the action-permission gate previously
//   403'd Compliance before the tier logic could ever run — dead letter.
//   The tier system (requiredRoles + requiredApprovals + the $50k
//   invariant) remains the sole amount-scoping authority; this extension
//   only grants the action-type authority the declared policy presupposes.
// =============================================================================

const logger = require('../src/config/logger');
const { Prisma } = require('@prisma/client');

// ── Admin Role Definitions ──────────────────────────────────────────────────
const ADMIN_ROLES = {
  SUPER_ADMIN: {
    name: 'Super Admin',
    job: 'Everything',
    can: ['Do everything in this portal', 'Add and remove people of the Azaman team'],
    cannot: [],
    permissions: ['*'],
    description: 'Full platform access, can manage other admins',
  },
  FINANCE_ADMIN: {
    name: 'Finance Admin',
    job: 'Money',
    can: ['See what was paid and what is owed back', 'Change fees and money limits', 'Approve money going out', 'Look after Susu'],
    cannot: ['Ban people', 'Verify people or businesses', 'Change how the app works'],
    permissions: [
      'reconciliation.view',
      'withdrawals.approve', 'withdrawals.review', 'withdrawals.export',
      'trades.view', 'trades.export', 'fees.manage',
      // Exact money settings: Finance Admin may read AND write quote TTLs, FX
      // spreads and the step-up threshold. Not general settings: a support or
      // read-only admin must not reach a money bound through this surface.
      'money.settings.view', 'money.settings.write',
      'susu.oversee', 'susu.health', 'susu.approve_payout',
      'vaults.view', 'vaults.approve',
      'audit.view', 'audit.export',
    ],
    description: 'Financial operations oversight',
  },
  SUPPORT_ADMIN: {
    name: 'Support Admin',
    job: 'Support',
    can: ['Answer people who write to Azaman', 'Act on reports and ban people', 'Decide disputes', 'Check identity papers'],
    cannot: ['Change fees', 'Approve money going out', 'Change how the app works'],
    permissions: [
      'users.view', 'users.ban', 'users.unban', 'users.kyc_approve', 'users.kyc_reject',
      'disputes.view', 'disputes.resolve', 'disputes.escalate',
      'trades.view', 'messages.view',
      // Answering what people write to Azaman (services/support/).
      'support.desk',
      'audit.view',
    ],
    description: 'User support and dispute resolution',
  },
  COMPLIANCE_ADMIN: {
    name: 'Compliance Admin',
    job: 'Business checks',
    can: ['Verify people and businesses', 'Take a verification back', 'Approve money going out', 'Read and save the audit log'],
    cannot: ['Ban people', 'Change fees', 'Change how the app works'],
    permissions: [
      'reconciliation.view',
      'withdrawals.approve', 'withdrawals.review', 'withdrawals.export',
      'users.view', 'users.kyc_approve', 'users.kyc_reject',
      'audit.view', 'audit.export', 'audit.delete',
      'reports.view', 'reports.export',
      'susu.health',
    ],
    description: 'Compliance and regulatory oversight',
  },
  // Keeps the servers running and answers people. No money figures, no
  // personal papers, no account can be changed.
  DEVELOPER_ADMIN: {
    name: 'Developer Admin',
    job: 'Developer',
    can: ['See how the servers are doing, their errors and slow parts', 'Answer people who write to Azaman', 'Read the audit log'],
    cannot: ['See money figures', 'See identity papers', 'Ban people or change accounts', 'Change how the app works'],
    permissions: ['system.view', 'support.desk', 'audit.view'],
    description: 'Servers and technical support',
  },
  READ_ONLY_ADMIN: {
    name: 'Read-Only Admin',
    job: 'Read only',
    can: ['See people, trades, disputes, reports and money settings', 'Read the audit log'],
    cannot: ['Change anything'],
    permissions: [
      'users.view', 'trades.view', 'withdrawals.review',
      'susu.health', 'vaults.view', 'disputes.view',
      'audit.view', 'reports.view',
      // Auditors may SEE the current money settings and their history; they may
      // not change a bound.
      'money.settings.view',
    ],
    description: 'View-only access for auditors',
  },
};

// ── Check admin permission ──────────────────────────────────────────────────
// r273 tranche 1 — RESERVED PERMISSIONS: 'users.role_change' is intentionally
// granted to NO specialized role. It guards the primary-role mutation
// endpoint (POST /api/admin/users/:id/role), which can elevate an account to
// ADMIN — a privilege-management operation reserved to SUPER_ADMIN ('*') and
// the legacy full-ADMIN fallback. Do not add it to a specialized role without
// a separate, reviewed policy change: specialized role provisioning goes
// through adminRoleAdminController, not the primary-role endpoint.
//
// r273 tranche 2 — ADDITIONAL RESERVED PERMISSIONS, same policy: granted to NO
// specialized role until a separate, reviewed policy change:
//   'platform.settings'       — global platform config (PUT /settings,
//                                PUT /version-gate) and their reads; a single
//                                knob that can lock out or wedge the whole
//                                platform, so reserved to SUPER_ADMIN/legacy.
//   'users.risk_tier'         — withdrawal risk-tier assignment; changes a
//                                user's financial rails without their consent.
//   'trades.account_approve'  — trade-account approve/reject; grants users
//                                managed trade accounts (a monetary-feature
//                                gate).
//   'business.manage'         — business suspend/unsuspend/delete and ad-post
//                                deletion; destructive back-office actions.
//   'messages.inject'         — injecting an admin message into a user's
//                                conversation; impersonation-adjacent.
function checkAdminPermission(user, permission) {
  if (!user || !user.role) return false;
  if (user.role.toUpperCase() === 'ADMIN') return true; // legacy full admin

  const roleDef = ADMIN_ROLES[user.role?.toUpperCase()];
  if (!roleDef) return false;
  return roleDef.permissions.includes('*') || roleDef.permissions.includes(permission);
}

// The permission list a resolved admin role holds, exactly as
// checkAdminPermission grants it: the legacy full ADMIN and SUPER_ADMIN hold
// every permission ('*'); a specialized role holds its catalog entry; anything
// else holds none.
function permissionsForAdminRole(role) {
  const normalized = String(role || '').trim().toUpperCase();
  if (normalized === 'ADMIN') return ['*'];
  const roleDef = ADMIN_ROLES[normalized];
  return roleDef ? [...roleDef.permissions] : [];
}

// ── Action-type → permission mapping ─────────────────────────────────────────
// Single authority for which role may initiate/approve/reject each action
// type. VENDOR_TIER_CHANGE has no permission in the current catalog, so it
// stays SUPER_ADMIN/legacy-ADMIN only until the catalog is formally extended.
const APPROVAL_ACTION_PERMISSIONS = Object.freeze({
  WITHDRAWAL: 'withdrawals.approve',
  SUSU_PAYOUT: 'susu.approve_payout',
  USER_BAN: 'users.ban',
  FEE_OVERRIDE: 'fees.manage',
  MANUAL_BALANCE_ADJUST: 'fees.manage',
});

function hasApprovalActionPermission(user, type) {
  const normalizedType = String(type || '').trim().toUpperCase();

  if (normalizedType === 'VENDOR_TIER_CHANGE') {
    const role = String(user?.role || '').trim().toUpperCase();
    return role === 'ADMIN' || role === 'SUPER_ADMIN';
  }

  const permission = APPROVAL_ACTION_PERMISSIONS[normalizedType];
  return Boolean(permission && checkAdminPermission(user, permission));
}

// ── Middleware: requireAdminPermission ─────────────────────────────────────
function requireAdminPermission(permission) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ success: false, message: 'Authentication required.' });
    if (!checkAdminPermission(req.user, permission)) {
      return res.status(403).json({
        success: false,
        message: `Admin permission required: ${permission}`,
        yourRole: req.user.role,
      });
    }
    next();
  };
}

// ── Multi-Step Approval Workflow ────────────────────────────────────────────
// High-value operations require approval from N admins based on amount tiers:
//   < $1k:     auto-approve (single admin can execute)
//   $1k-$10k:  1 admin approval
//   $10k-$50k: 2 admin approvals
//   > $50k:    3 admin approvals (including 1 finance/compliance admin)

const APPROVAL_TIERS = [
  { threshold: 50000, requiredApprovals: 3, requiredRoles: ['SUPER_ADMIN', 'FINANCE_ADMIN', 'COMPLIANCE_ADMIN'] },
  { threshold: 10000, requiredApprovals: 2, requiredRoles: ['SUPER_ADMIN', 'FINANCE_ADMIN', 'COMPLIANCE_ADMIN'] },
  { threshold: 1000,  requiredApprovals: 1, requiredRoles: [] },
  { threshold: 0,      requiredApprovals: 0, requiredRoles: [] }, // auto-approve
];

function getApprovalTier(amount) {
  for (const tier of APPROVAL_TIERS) {
    if (amount >= tier.threshold) return tier;
  }
  return APPROVAL_TIERS[APPROVAL_TIERS.length - 1];
}

// Type-aware approval requirement: non-monetary operations are not
// legitimately represented by a money amount, so they must never fall into
// the zero-approval auto-approve tier. They always require one approval from
// a second authorized admin (the requester can never self-approve).
function getApprovalRequirement(type, amount) {
  const normalizedType = String(type || '').trim().toUpperCase();

  if (normalizedType === 'USER_BAN' || normalizedType === 'VENDOR_TIER_CHANGE') {
    return {
      requiredApprovals: 1,
      requiredRoles: [],
    };
  }

  const tier = getApprovalTier(amount);

  return {
    requiredApprovals: tier.requiredApprovals,
    requiredRoles: tier.requiredRoles,
  };
}

// The value that sizes a withdrawal's approval tier, in the tiers' USD terms.
// A native cedi payout (settlementCurrency GHS_NATIVE) is stored with amount 0
// and its real value in amountGhs, so sizing it from `amount` put every cedi
// payout, however large, in the no-approval tier. It is valued at the
// platform's transaction rate, read through the same fresh-rate gate quotes
// use (getFreshServerRateGhsPerUsdc: an external KOTANI_PAY observation within
// the freshness window, not superseded by a manual change). A GHS-only payout
// itself uses no rate. It fails closed to the strictest tier (Infinity):
//  - with no fresh, trusted rate (RateUnavailableError). Reading the raw
//    liveRetailRate never failed, since that column defaults to 12.50;
//  - with a missing, zero or negative amountGhs, which would otherwise size
//    as 0, the no-approval tier.
// The division is exact (Decimal); only the final value is a Number, as the
// tier thresholds compare Numbers.
async function withdrawalApprovalValue(db, withdrawal) {
  if (String(withdrawal.settlementCurrency || '') !== 'GHS_NATIVE') return Number(withdrawal.amount);
  let amountGhs;
  try {
    amountGhs = withdrawal.amountGhs != null ? new Prisma.Decimal(withdrawal.amountGhs) : null;
  } catch (_) {
    amountGhs = null;
  }
  if (!amountGhs || !amountGhs.isFinite() || !amountGhs.greaterThan(0)) return Number.POSITIVE_INFINITY;
  const { getFreshServerRateGhsPerUsdc, RateUnavailableError } = require('../src/services/transactionQuoteService');
  let rate;
  try {
    ({ rateGhsPerUsdcExact: rate } = await getFreshServerRateGhsPerUsdc({ prisma: db }));
  } catch (err) {
    if (err instanceof RateUnavailableError) return Number.POSITIVE_INFINITY;
    throw err;
  }
  if (!rate || !rate.greaterThan(0)) return Number.POSITIVE_INFINITY;
  return Number(amountGhs.div(rate));
}

// The value that sizes an approval request's tier. A WITHDRAWAL request is
// sized from the withdrawal it is bound to (entityId), exactly as the request
// was formed and as approveWithdrawal sizes it: request.amount holds the
// withdrawal's USDC amount, which is 0 for a cedi payout. A request whose
// withdrawal does not exist (formed before requests were bound to one) keeps
// its stored amount: its approval can never release a withdrawal, since
// approveWithdrawal accepts only evidence bound to a real withdrawal's id.
async function approvalRequestValue(db, request) {
  const stored = Number(request.amount);
  if (String(request.type || '').trim().toUpperCase() !== 'WITHDRAWAL') return stored;
  const withdrawalId = /^\d+$/.test(String(request.entityId || '').trim()) ? parseInt(request.entityId, 10) : NaN;
  if (!Number.isInteger(withdrawalId)) return stored;
  const withdrawal = await db.withdrawal.findUnique({
    where: { id: withdrawalId },
    select: { id: true, amount: true, amountGhs: true, settlementCurrency: true },
  });
  if (!withdrawal) return stored;
  return withdrawalApprovalValue(db, withdrawal);
}

// Role eligibility for a tier's requiredRoles set. Legacy ADMIN always
// qualifies; an empty requiredRoles list means any admin role may approve.
function isApprovalRoleEligible(role, requiredRoles) {
  const normalizedRole = String(role || '').trim().toUpperCase();
  if (!requiredRoles || requiredRoles.length === 0) return true;
  return requiredRoles.includes(normalizedRole) || normalizedRole === 'ADMIN';
}

// ── Authoritative admin-role resolution (r272 P0 follow-up) ──────────────────
// The ONLY persistent source of a specialized admin role is the
// AdminRoleAssignment table; the Prisma Role enum deliberately holds only
// USER/VENDOR/ADMIN. A role name in a JWT, a request body, or a recorded
// approval JSON is NEVER evidence of a role — approveRequest stamps and
// approveWithdrawal consumes roles resolved from live database state.
//
// Resolution rules (fail closed):
//   • No live user row, deleted, or banned → null (no admin role at all).
//   • Valid specialized assignment AND the account still holds
//     User.role = ADMIN → the assigned specialized role.
//   • Otherwise: legacy 'ADMIN' if User.role = ADMIN, else null.
// Demoting the account to USER/VENDOR instantly strips specialized powers
// even if an assignment row lingers.
const SPECIALIZED_ADMIN_ROLES = new Set(Object.keys(ADMIN_ROLES));

async function resolveEffectiveAdminRole(db, userId) {
  const [assignment, user] = await Promise.all([
    db.adminRoleAssignment.findUnique({ where: { userId } }),
    db.user.findUnique({
      where: { id: userId },
      // createdAt is selected for the orphan-assignment guard below.
      select: { role: true, isDeleted: true, banStatus: true, createdAt: true },
    }),
  ]);
  if (!user || user.isDeleted) return null;
  if (user.banStatus && user.banStatus !== 'ACTIVE') return null;

  const storedRole = String(user.role || '').trim().toUpperCase();
  const assignedRole = assignment
    ? String(assignment.role || '').trim().toUpperCase()
    : null;

  // ── Orphan-assignment guard (2026-11-15) ────────────────────────────────
  // AdminRoleAssignment.userId has NO foreign key to User, so an assignment
  // can OUTLIVE the account it was granted to. If the id sequence is recycled
  // (the test battery does TRUNCATE "User" RESTART IDENTITY CASCADE, which
  // cannot reach this table; a restore or sequence reset does the same in
  // production) then findUnique({ userId }) returns that foreign row and a
  // brand-new account silently inherits a specialized role nobody granted it.
  // That is authority widening from a stale row, and it was observed: a fresh
  // ADMIN was refused users.ban (403) because it inherited a READ_ONLY_ADMIN
  // assignment from an earlier suite.
  // An assignment cannot legitimately predate its account: the user row must
  // exist before a role can be assigned. Ids get recycled; timestamps do not.
  // So assignedAt < createdAt is proof of an orphan, and it is ignored rather
  // than trusted. Failing closed here would punish a legitimate account for a
  // row it never had, so the account's own stored role is used instead.
  if (assignedRole && assignment.assignedAt && user.createdAt && assignment.assignedAt < user.createdAt) {
    logger.warn(
      {
        userId,
        orphanedRole: assignedRole,
        assignmentCreatedAt: assignment.assignedAt,
        accountCreatedAt: user.createdAt,
      },
      '[adminRbac] ignoring AdminRoleAssignment that predates the account (recycled id / orphan row)'
    );
    return storedRole === 'ADMIN' ? 'ADMIN' : null;
  }

  if (storedRole !== 'ADMIN') return null;
  if (!assignment) return 'ADMIN';
  return SPECIALIZED_ADMIN_ROLES.has(assignedRole) ? assignedRole : null;
}

// ── Deterministic conflict mapping ─────────────────────────────────────────
// Never surface raw Prisma errors for expected state conflicts.
const APPROVAL_ERROR_STATUS = Object.freeze({
  APPROVAL_NOT_FOUND: 404,
  APPROVAL_NOT_PENDING: 400,
  APPROVAL_STATE_CONFLICT: 409,
  APPROVAL_CONFLICT: 409,
  APPROVAL_DUPLICATE: 400,
  APPROVAL_SELF: 400,
  APPROVAL_FORBIDDEN_TYPE: 403,
  APPROVAL_FORBIDDEN_ROLE: 403,
  APPROVAL_FORBIDDEN_FINANCE: 403,
});

function sendApprovalError(res, err) {
  const status = APPROVAL_ERROR_STATUS[err.code] || 500;
  const body = {
    success: false,
    message: err.code ? err.message : 'Failed to process approval request.',
  };
  // 409 conflict responses carry the deterministic machine code; 403s carry
  // the caller's role (matching the original API shapes). Never include a
  // raw Prisma error string.
  if (status === 409) body.code = err.code;
  if (status === 403) body.yourRole = err.yourRole;
  return res.status(status).json(body);
}

function approvalError(code, message, yourRole) {
  const err = new Error(message);
  err.code = code;
  if (yourRole !== undefined) err.yourRole = yourRole;
  return err;
}

// ── POST /api/admin/approvals ────────────────────────────────────────────────
async function createApprovalRequest(req, res) {
  try {
    const prisma = req.app.get('prisma');
    const { type, entityId, amount, description, metadata } = req.body;
    const userId = req.user.id;

    const validTypes = ['WITHDRAWAL', 'SUSU_PAYOUT', 'VENDOR_TIER_CHANGE', 'USER_BAN', 'FEE_OVERRIDE', 'MANUAL_BALANCE_ADJUST'];
    if (!validTypes.includes(type)) {
      return res.status(400).json({ success: false, message: 'Invalid approval type.' });
    }

    // r272 P0 follow-up: the requester's authority is resolved from the
    // authoritative server-side role source (AdminRoleAssignment + live
    // User row), never from the JWT's role claim.
    const effectiveRole = await resolveEffectiveAdminRole(prisma, userId);
    const actingUser = { id: userId, role: effectiveRole };
    if (!effectiveRole) {
      return res.status(403).json({
        success: false,
        message: 'Your admin role could not be verified against the authoritative role source.',
        yourRole: effectiveRole,
      });
    }

    // The requester must hold the permission for the action being requested.
    if (!hasApprovalActionPermission(actingUser, type)) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to create an approval request for this action type.',
        yourRole: effectiveRole,
      });
    }

    const amt = parseFloat(amount) || 0;

    // P0 (r272 follow-up) — WITHDRAWAL approval evidence is BOUND to the
    // persisted withdrawal: entityId must reference an existing PENDING
    // withdrawal, and the tier-deciding amount is the withdrawal's OWN
    // amount, never the client-supplied one. Before this, a request could
    // be created for e.g. 15,000 (2-approval tier) and later consumed to
    // authorize a 60,000 withdrawal (3-approval tier + Finance/Compliance).
    // The recorded amount is kept in exact Decimal form — the stored
    // evidence equals the authoritative amount to the stored scale.
    let authoritativeAmount;
    let tierValue;
    if (type === 'WITHDRAWAL') {
        const withdrawalId = parseInt(entityId, 10);
        if (!withdrawalId || isNaN(withdrawalId)) {
            return res.status(400).json({
                success: false,
                message: 'For WITHDRAWAL approval requests, entityId must be the withdrawal ID.',
            });
        }
        const withdrawal = await prisma.withdrawal.findUnique({
            where: { id: withdrawalId },
            select: { id: true, amount: true, amountGhs: true, settlementCurrency: true, status: true }
        });
        if (!withdrawal) {
            return res.status(404).json({
                success: false,
                message: `Withdrawal ${withdrawalId} does not exist; approval evidence must be bound to a real withdrawal.`,
            });
        }
        if (withdrawal.status !== 'PENDING') {
            return res.status(409).json({
                success: false,
                message: `Withdrawal ${withdrawalId} is ${withdrawal.status}, not PENDING — ineligible for approval evidence.`,
            });
        }
        const persistedAmount = new Prisma.Decimal(withdrawal.amount);
        if (amt > 0 && !new Prisma.Decimal(amt).equals(persistedAmount)) {
            return res.status(400).json({
                success: false,
                message: `Approval request amount ${amt} does not match withdrawal ${withdrawalId}'s actual amount ${persistedAmount.toString()}.`,
            });
        }
        authoritativeAmount = persistedAmount;
        // The tier is sized from the payout's real value (a cedi payout's
        // amount column is 0).
        tierValue = await withdrawalApprovalValue(prisma, withdrawal);
    }

    const requirement = getApprovalRequirement(
        type,
        tierValue !== undefined ? tierValue : (authoritativeAmount ? Number(authoritativeAmount) : amt)
    );

    const request = await prisma.adminApprovalRequest.create({
      data: {
        type,
        entityId,
        amount: authoritativeAmount !== undefined ? authoritativeAmount : amt,
        description,
        metadata: metadata || {},
        requestedBy: userId,
        requiredApprovals: requirement.requiredApprovals,
        status: requirement.requiredApprovals === 0 ? 'AUTO_APPROVED' : 'PENDING',
        approvals: requirement.requiredApprovals === 0
          ? [{ userId, role: effectiveRole, auto: true, at: new Date().toISOString() }]
          : [],
      },
    });

    return res.json({
      success: true,
      request,
      autoApproved: requirement.requiredApprovals === 0,
      message: requirement.requiredApprovals === 0
        ? 'Auto-approved (below threshold).'
        : `Approval required from ${requirement.requiredApprovals} admin(s).`,
    });
  } catch (err) {
    logger.error({ err }, '[adminRbac] createApproval error');
    return res.status(500).json({ success: false, message: 'Failed to create approval request.' });
  }
}

// ── POST /api/admin/approvals/:id/approve ───────────────────────────────────
async function approveRequest(req, res) {
  try {
    const prisma = req.app.get('prisma');
    const requestId = parseInt(req.params.id);
    const userId = req.user.id;

    const result = await prisma.$transaction(async (tx) => {
      const request = await tx.adminApprovalRequest.findUnique({
        where: { id: requestId },
      });

      if (!request) {
        throw approvalError('APPROVAL_NOT_FOUND', 'Request not found.');
      }
      if (request.status !== 'PENDING') {
        throw approvalError('APPROVAL_NOT_PENDING', `Request is ${request.status}.`);
      }

      // r272 P0 follow-up: the approver's authority is resolved INSIDE the
      // transaction from the authoritative role source — never from the
      // JWT's role claim. Everything downstream (permission gate, tier
      // eligibility, the >= $50k Finance/Compliance participation check,
      // and the recorded evidence stamp) uses this resolved role.
      const effectiveRole = await resolveEffectiveAdminRole(tx, userId);
      const actingUser = { id: userId, role: effectiveRole };
      if (!effectiveRole) {
        throw approvalError(
          'APPROVAL_FORBIDDEN_ROLE',
          'Your admin role could not be verified against the authoritative role source.',
          effectiveRole
        );
      }

      // Approve the action type the STORED request is for, per the requestor's
      // stored type — never a client-supplied type.
      if (!hasApprovalActionPermission(actingUser, request.type)) {
        throw approvalError(
          'APPROVAL_FORBIDDEN_TYPE',
          'You are not authorized to approve this action type.',
          effectiveRole
        );
      }

      const approvals = Array.isArray(request.approvals) ? request.approvals : [];

      // Check if already approved by this admin
      if (approvals.some(a => a.userId === userId)) {
        throw approvalError('APPROVAL_DUPLICATE', 'You have already approved this request.');
      }

      // Can't approve your own request (unless auto-approve)
      if (request.requestedBy === userId) {
        throw approvalError('APPROVAL_SELF', 'Cannot approve your own request.');
      }

      // Tier role eligibility for the request's real value (a cedi payout's
      // request.amount is 0; it is sized from its withdrawal).
      const tierValue = await approvalRequestValue(tx, request);
      const tier = getApprovalTier(tierValue);
      if (!isApprovalRoleEligible(effectiveRole, tier.requiredRoles)) {
        throw approvalError(
          'APPROVAL_FORBIDDEN_ROLE',
          'Your admin role is not eligible to approve this request.',
          effectiveRole
        );
      }

      // >= $50k requires at least one Finance or Compliance admin approval.
      // Recorded role strings are audit evidence, never the trust basis:
      // prior participation is re-derived from the authoritative role
      // source inside this same transaction.
      if (tierValue >= 50000) {
        const priorUserIds = [...new Set(
          approvals.map((a) => a?.userId).filter((uid) => Number.isInteger(uid))
        )];
        const priorRoles = await Promise.all(
          priorUserIds.map((uid) => resolveEffectiveAdminRole(tx, uid))
        );
        const financeOrComplianceAlreadyPresent = priorRoles.some(
          (role) => role === 'FINANCE_ADMIN' || role === 'COMPLIANCE_ADMIN'
        );

        const currentIsFinanceOrCompliance =
          effectiveRole === 'FINANCE_ADMIN' || effectiveRole === 'COMPLIANCE_ADMIN';

        if (!financeOrComplianceAlreadyPresent && !currentIsFinanceOrCompliance) {
          throw approvalError(
            'APPROVAL_FORBIDDEN_FINANCE',
            'At least one Finance or Compliance admin approval is required for requests of $50,000 or more.',
            effectiveRole
          );
        }
      }

      // The evidence stamp records the role RESOLVED from the authoritative
      // source — a JWT role claim can never inject a role into evidence.
      const newApprovals = [
        ...approvals,
        {
          userId,
          role: effectiveRole,
          at: new Date().toISOString(),
        },
      ];

      const isFullyApproved =
        newApprovals.length >= Number(request.requiredApprovals);

      // Compare-and-swap: if another admin changed the approvals JSON while we
      // were deciding, this guarded update claims 0 rows instead of
      // overwriting their approval.
      const claimed = await tx.adminApprovalRequest.updateMany({
        where: {
          id: requestId,
          status: 'PENDING',
          approvals: { equals: approvals },
        },
        data: {
          approvals: newApprovals,
          status: isFullyApproved ? 'APPROVED' : 'PENDING',
          approvedBy: isFullyApproved ? userId : null,
          approvedAt: isFullyApproved ? new Date() : null,
        },
      });

      if (claimed.count !== 1) {
        throw approvalError(
          'APPROVAL_CONFLICT',
          'This approval request changed while you were approving it. Please refresh and try again.'
        );
      }

      const updated = await tx.adminApprovalRequest.findUnique({
        where: { id: requestId },
      });

      return { request: updated, isFullyApproved };
    });

    // Socket notify other admins. It read app 'io' (the server registers
    // 'socketio') and sent to admin_room, a room nobody joins; the room every
    // verified admin joins is admin_ops_room.
    const io = req.app.get('socketio') || req.app.get('io');
    if (io && result.isFullyApproved) {
      io.to('admin_ops_room').emit('approval_completed', {
        requestId,
        type: result.request.type,
        entityId: result.request.entityId,
        amount: parseFloat(result.request.amount.toString()),
      });
    }

    const approvalsCount = Array.isArray(result.request.approvals)
      ? result.request.approvals.length
      : 0;

    return res.json({
      success: true,
      request: result.request,
      fullyApproved: result.isFullyApproved,
      message: result.isFullyApproved
        ? 'Request fully approved. Action can now be executed.'
        : `Approval recorded. ${result.request.requiredApprovals - approvalsCount} more needed.`,
    });
  } catch (err) {
    if (err.code && APPROVAL_ERROR_STATUS[err.code]) {
      return sendApprovalError(res, err);
    }
    logger.error({ err }, '[adminRbac] approve error');
    return res.status(500).json({ success: false, message: 'Failed to approve.' });
  }
}

// ── POST /api/admin/approvals/:id/reject ────────────────────────────────────
async function rejectRequest(req, res) {
  try {
    const prisma = req.app.get('prisma');
    const requestId = parseInt(req.params.id);
    const { reason } = req.body;

    const updated = await prisma.$transaction(async (tx) => {
      const request = await tx.adminApprovalRequest.findUnique({
        where: { id: requestId },
      });

      if (!request) {
        throw approvalError('APPROVAL_NOT_FOUND', 'Request not found.');
      }

      // r272 P0 follow-up: rejection authority is resolved from the
      // authoritative role source too — the JWT role claim decides nothing.
      const effectiveRole = await resolveEffectiveAdminRole(tx, req.user.id);
      const actingUser = { id: req.user.id, role: effectiveRole };
      if (!effectiveRole) {
        throw approvalError(
          'APPROVAL_FORBIDDEN_ROLE',
          'Your admin role could not be verified against the authoritative role source.',
          effectiveRole
        );
      }

      // Rejection authority follows the stored request type, not a
      // client-supplied type.
      if (!hasApprovalActionPermission(actingUser, request.type)) {
        throw approvalError(
          'APPROVAL_FORBIDDEN_TYPE',
          'You are not authorized to approve this action type.',
          effectiveRole
        );
      }

      // Atomic claim: only one transition out of PENDING can ever win.
      const claim = await tx.adminApprovalRequest.updateMany({
        where: {
          id: requestId,
          status: 'PENDING',
        },
        data: {
          status: 'REJECTED',
          rejectedBy: req.user.id,
          rejectedAt: new Date(),
          rejectionReason: reason || 'No reason provided.',
        },
      });

      if (claim.count !== 1) {
        const current = await tx.adminApprovalRequest.findUnique({
          where: { id: requestId },
        });

        if (!current) {
          throw approvalError('APPROVAL_NOT_FOUND', 'Request not found.');
        }

        throw approvalError('APPROVAL_STATE_CONFLICT', `Request is ${current.status}.`);
      }

      return tx.adminApprovalRequest.findUnique({
        where: { id: requestId },
      });
    });

    return res.json({ success: true, request: updated, message: 'Request rejected.' });
  } catch (err) {
    if (err.code && APPROVAL_ERROR_STATUS[err.code]) {
      return sendApprovalError(res, err);
    }
    logger.error({ err }, '[adminRbac] reject error');
    return res.status(500).json({ success: false, message: 'Failed to reject.' });
  }
}

// ── GET /api/admin/approvals ─────────────────────────────────────────────────
async function listApprovals(req, res) {
  try {
    if (!checkAdminPermission(req.user, 'audit.view')) {
      return res.status(403).json({
        success: false,
        message: 'Admin permission required: audit.view',
        yourRole: req.user.role,
      });
    }

    const prisma = req.app.get('prisma');
    const status = req.query.status || 'PENDING';
    const limit = Math.min(parseInt(req.query.limit) || 50, 100);

    const requests = await prisma.adminApprovalRequest.findMany({
      where: status === 'ALL' ? {} : { status },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    return res.json({ success: true, requests });
  } catch (err) {
    logger.error({ err }, '[adminRbac] list error');
    return res.status(500).json({ success: false, message: 'Failed to list approvals.' });
  }
}

// ── Audit Log Export ────────────────────────────────────────────────────────
async function exportAuditLog(req, res) {
  try {
    if (!checkAdminPermission(req.user, 'audit.export')) {
      return res.status(403).json({
        success: false,
        message: 'Admin permission required: audit.export',
        yourRole: req.user.role,
      });
    }

    const prisma = req.app.get('prisma');
    const format = (req.query.format || 'json').toLowerCase();
    const startDate = req.query.startDate ? new Date(req.query.startDate) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endDate = req.query.endDate ? new Date(req.query.endDate) : new Date();
    const category = req.query.category;

    const where = {
      createdAt: { gte: startDate, lte: endDate },
      ...(category ? { targetType: category } : {}),
    };

    const logs = await prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 10000, // safety cap
    });

    if (format === 'csv') {
      const headers = ['id', 'actorId', 'action', 'targetType', 'targetId', 'metadata', 'ipAddress', 'createdAt'];
      const rows = logs.map(l => [
        l.id,
        l.actorId,
        l.action,
        l.targetType || '',
        l.targetId || '',
        JSON.stringify(l.metadata || {}),
        l.ipAddress || '',
        l.createdAt.toISOString(),
      ]);

      const csv = [headers.join(','), ...rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','))].join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="audit_log_${new Date().toISOString().split('T')[0]}.csv"`);
      return res.send(csv);
    }

    return res.json({ success: true, count: logs.length, logs, exportedAt: new Date().toISOString() });
  } catch (err) {
    logger.error({ err }, '[adminRbac] export error');
    return res.status(500).json({ success: false, message: 'Failed to export audit log.' });
  }
}

// ── Susu Health Dashboard ────────────────────────────────────────────────────
async function getSusuHealthDashboard(req, res) {
  try {
    if (!checkAdminPermission(req.user, 'susu.health')) {
      return res.status(403).json({
        success: false,
        message: 'Admin permission required: susu.health',
        yourRole: req.user.role,
      });
    }

    const prisma = req.app.get('prisma');
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    // Aggregate Susu stats from actual models
    const [
      totalGroups,
      activeGroups,
      completedGroups,
      totalMembers,
      totalCycles,
      paidOutCycles,
      defaultedCycles,
      totalContributions,
    ] = await Promise.all([
      prisma.susuGroup.count(),
      prisma.susuGroup.count({ where: { status: 'ACTIVE' } }),
      prisma.susuGroup.count({ where: { status: 'COMPLETED' } }),
      prisma.susuMember.count(),
      prisma.susuCycle.count(),
      prisma.susuCycle.count({ where: { status: 'PAID_OUT' } }),
      prisma.susuCycle.count({ where: { status: 'DEFAULTED' } }),
      prisma.susuContribution.aggregate({ _sum: { amountUsdc: true } }),
    ]);

    // Recent cycles with defaults
    const cyclesWithDefaults = await prisma.susuCycle.findMany({
      where: { defaultsCount: { gte: 1 }, createdAt: { gte: thirtyDaysAgo } },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        id: true, cycleNumber: true, susuGroupId: true,
        payoutAmount: true, defaultsCount: true, status: true, collectionDate: true,
      },
    });

    // Health metrics
    const completionRate = totalGroups > 0
      ? ((completedGroups / totalGroups) * 100).toFixed(1)
      : '0.0';

    const cycleCompletionRate = totalCycles > 0
      ? ((paidOutCycles / totalCycles) * 100).toFixed(1)
      : '0.0';

    const avgGroupSize = totalGroups > 0
      ? (totalMembers / totalGroups).toFixed(1)
      : '0.0';

    const totalPayouts = await prisma.susuCycle.aggregate({
      where: { status: 'PAID_OUT' },
      _sum: { payoutAmount: true },
    });

    // At-risk groups: groups with cycles that have defaults
    const atRiskGroupIds = await prisma.susuCycle.findMany({
      where: { defaultsCount: { gte: 1 }, status: { in: ['COLLECTING', 'COLLECTING_GRACE'] } },
      distinct: ['susuGroupId'],
      select: { susuGroupId: true },
      take: 10,
    });

    const atRiskGroups = atRiskGroupIds.length > 0
      ? await prisma.susuGroup.findMany({
          where: { id: { in: atRiskGroupIds.map(g => g.susuGroupId) } },
          select: {
            id: true, status: true, contributionUsdc: true,
            totalCycles: true, startDate: true,
            cycles: { select: { cycleNumber: true, defaultsCount: true, status: true }, take: 1, orderBy: { cycleNumber: 'desc' } },
          },
        })
      : [];

    // Recent payouts (last 30 days)
    const recentPayouts = await prisma.susuCycle.findMany({
      where: { paidOutAt: { gte: thirtyDaysAgo } },
      orderBy: { paidOutAt: 'desc' },
      take: 10,
      select: { id: true, cycleNumber: true, susuGroupId: true, payoutAmount: true, payoutUserId: true, paidOutAt: true, feeUsdc: true },
    });

    return res.json({
      success: true,
      summary: {
        totalGroups,
        activeGroups,
        completedGroups,
        completionRate: parseFloat(completionRate),
        totalMembers,
        avgGroupSize: parseFloat(avgGroupSize),
        totalCycles,
        paidOutCycles,
        defaultedCycles,
        cycleCompletionRate: parseFloat(cycleCompletionRate),
        totalContributions: parseFloat(totalContributions._sum?.amountUsdc?.toString() || '0'),
        totalPayouts: parseFloat(totalPayouts._sum?.payoutAmount?.toString() || '0'),
        totalFeesCollected: 0, // TODO: aggregate from feeUsdc
      },
      atRiskGroups,
      cyclesWithDefaults,
      recentPayouts,
      generatedAt: now.toISOString(),
    });
  } catch (err) {
    logger.error({ err }, '[adminRbac] susu health error');
    return res.status(500).json({ success: false, message: 'Failed to load Susu health dashboard.' });
  }
}

// ── GET /api/admin/roles ─────────────────────────────────────────────────────
async function getAdminRoles(req, res) {
  return res.json({ success: true, roles: ADMIN_ROLES });
}

module.exports = {
  ADMIN_ROLES,
  resolveEffectiveAdminRole,
  checkAdminPermission,
  requireAdminPermission,
  createApprovalRequest,
  approveRequest,
  rejectRequest,
  listApprovals,
  exportAuditLog,
  getSusuHealthDashboard,
  getAdminRoles,
  getApprovalTier,
  getApprovalRequirement,
  withdrawalApprovalValue,
  permissionsForAdminRole,
  hasApprovalActionPermission,
  isApprovalRoleEligible,
};
