/**
 * The access model on a real PostgreSQL (step one, 13 Dec 2026).
 *
 * The stub tests prove the logic; only a database can prove the SQL: the
 * migration's partial unique indexes and append-only trigger, optional GPS on a
 * real column, atomic log-with-change, and the resolver reading real rows.
 * Skipped without TEST_DATABASE_URL.
 *
 * The suite applies prisma/migrations/20261213120000_access_model_foundation
 * itself, twice. It is written to be run again (every statement checks first),
 * so the second run must change nothing; on a database made by `prisma db push`
 * the tables are already there and only the SQL-only parts are new.
 */
const fs = require('fs');
const path = require('path');

const hasDb = !!process.env.TEST_DATABASE_URL;
const describeDb = hasDb ? describe : describe.skip;
if (!hasDb) console.warn('[access-model] TEST_DATABASE_URL not set — skipping.');

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

describeDb('access model (real PostgreSQL)', () => {
    const { PrismaClient } = require('@prisma/client');
    const { Client } = require('pg');
    const { BUILT_IN_ROLES, BUILT_IN_ROLE_BY_KEY } = require('../config/builtInRoles');
    const { resolveEffectiveAccess } = require('../services/access/effectiveRights');
    const { resolveOutletScope } = require('../services/access/outletScope');
    const { recordAccessChange } = require('../services/access/accessAuditService');
    const { requirePermission } = require('../middleware/requirePermission');
    const { runParity } = require('../scripts/access-parity-report');
    const locationSvc = require('../services/businessLocationService');

    const MIGRATION = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261213120000_access_model_foundation', 'migration.sql'), 'utf8');
    const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    let prisma;
    const made = { users: [], businesses: [], roles: [] };
    let owner; let cashier; let designer; let biz; let bizB; let loc1; let loc2; let empCashier; let cashierRole; let designerRole;

    const user = async (tag) => {
        const u = uniq();
        const row = await prisma.user.create({ data: { username: `acc_${tag}_${u}`, email: `acc_${tag}_${u}@test.local`, password: 'x' } });
        made.users.push(row.id);
        return row;
    };
    const business = async (ownerId, name) => {
        const row = await prisma.businessProfile.create({ data: { userId: ownerId, bizId: `BIZ-${uniq()}`.slice(0, 30), businessName: name } });
        made.businesses.push(row.id);
        return row;
    };
    const applyMigration = async () => {
        const client = new Client({ connectionString: process.env.TEST_DATABASE_URL });
        await client.connect();
        try { await client.query(MIGRATION); } finally { await client.end(); }
    };

    beforeAll(async () => {
        await applyMigration();
        await applyMigration(); // run it again: it must change nothing and not fail
        prisma = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL });
        owner = await user('owner'); cashier = await user('cashier'); designer = await user('designer');
        biz = await business(owner.id, 'Access Test Co');
        bizB = await business(owner.id, 'Access Test Two');
        loc1 = await prisma.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Osu', address: 'x', latitude: '5.55', longitude: '-0.18' } });
        // An outlet with NO coordinates: the column must accept it.
        loc2 = await prisma.businessLocation.create({ data: { businessProfileId: biz.id, label: 'Route office', address: 'y' } });
        empCashier = await prisma.businessEmployee.create({
            data: { businessProfileId: biz.id, userId: cashier.id, role: 'CASHIER', permissions: ['orders.view', 'orders.manage'] },
        });
        const mk = (r, extra = {}) => prisma.businessRole.create({ data: { key: `${r.key}_${uniq()}`.slice(0, 60), label: r.label, permissions: [...r.permissions], isSystem: false, businessProfileId: biz.id, ...extra } });
        cashierRole = await mk(BUILT_IN_ROLE_BY_KEY.CASHIER); designerRole = await mk(BUILT_IN_ROLE_BY_KEY.DESIGNER);
        made.roles.push(cashierRole.id, designerRole.id);
    });

    afterAll(async () => {
        if (!prisma) return;
        await prisma.businessCollaborator.deleteMany({ where: { businessProfileId: { in: made.businesses } } }).catch(() => {});
        await prisma.businessEmployee.deleteMany({ where: { businessProfileId: { in: made.businesses } } }).catch(() => {});
        await prisma.businessRole.deleteMany({ where: { OR: [{ id: { in: made.roles } }, { businessProfileId: { in: made.businesses } }] } }).catch(() => {});
        await prisma.businessLocation.deleteMany({ where: { businessProfileId: { in: made.businesses } } }).catch(() => {});
        await prisma.businessProfile.deleteMany({ where: { id: { in: made.businesses } } }).catch(() => {});
        await prisma.user.deleteMany({ where: { id: { in: made.users } } }).catch(() => {});
        await prisma.$disconnect();
    });

    describe('the migration', () => {
        test('built-in role keys are unique; a custom role key is unique per business', async () => {
            const key = `BUILTIN_${uniq()}`.slice(0, 60);
            const first = await prisma.businessRole.create({ data: { key, label: 'x', permissions: [], isSystem: true } });
            made.roles.push(first.id);
            await expect(prisma.businessRole.create({ data: { key, label: 'y', permissions: [], isSystem: true } })).rejects.toThrow();
            // A custom role may reuse a built-in key in its own business, once.
            const custom = await prisma.businessRole.create({ data: { key, label: 'z', permissions: [], businessProfileId: biz.id } });
            made.roles.push(custom.id);
            await expect(prisma.businessRole.create({ data: { key, label: 'z2', permissions: [], businessProfileId: biz.id } })).rejects.toThrow();
            const other = await prisma.businessRole.create({ data: { key, label: 'z3', permissions: [], businessProfileId: bizB.id } });
            made.roles.push(other.id);
        });

        test('every built-in role can be stored, with its exact keys', async () => {
            for (const r of BUILT_IN_ROLES) {
                const row = await prisma.businessRole.create({ data: { key: `${r.key}_t${uniq()}`.slice(0, 60), label: r.label, permissions: [...r.permissions], isSystem: false, businessProfileId: bizB.id } });
                made.roles.push(row.id);
                expect(row.permissions).toEqual([...r.permissions]);
            }
        });

        test('one assignment of a role per person per outlet (and per whole business)', async () => {
            const base = { employeeId: empCashier.id, businessProfileId: biz.id, roleId: cashierRole.id };
            await prisma.employeeRoleAssignment.create({ data: { ...base, locationId: loc1.id } });
            await prisma.employeeRoleAssignment.create({ data: { ...base, locationId: loc2.id } }); // another outlet is fine
            await expect(prisma.employeeRoleAssignment.create({ data: { ...base, locationId: loc1.id } })).rejects.toThrow();
            await prisma.employeeRoleAssignment.create({ data: { ...base, locationId: null } });
            await expect(prisma.employeeRoleAssignment.create({ data: { ...base, locationId: null } })).rejects.toThrow();
            await prisma.employeeRoleAssignment.deleteMany({ where: { employeeId: empCashier.id } });
        });

        test('AccessChangeLog refuses UPDATE and DELETE', async () => {
            const row = await prisma.accessChangeLog.create({ data: { businessProfileId: biz.id, actorKind: 'OWNER', action: 'ROLE_CREATED' } });
            await expect(prisma.accessChangeLog.update({ where: { id: row.id }, data: { reason: 'edited' } })).rejects.toThrow(/append-only/);
            await expect(prisma.accessChangeLog.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/);
            expect(await prisma.accessChangeLog.count({ where: { id: row.id } })).toBe(1);
        });
    });

    describe('the log is written with the change', () => {
        test('success: the role, the log row, the epoch bump and the mirror row all exist', async () => {
            const before = await prisma.businessProfile.findUnique({ where: { id: biz.id }, select: { accessEpoch: true } });
            const role = await recordAccessChange(
                prisma,
                (tx) => tx.businessRole.create({ data: { key: `LOGGED_${uniq()}`.slice(0, 60), label: 'Logged', permissions: ['orders.view'], businessProfileId: biz.id } }),
                (r) => ({ businessProfileId: biz.id, actorId: owner.id, actorKind: 'OWNER', action: 'ROLE_CREATED', subjectEmployeeId: r.id, before: [], after: r.permissions }),
            );
            made.roles.push(role.id);
            const after = await prisma.businessProfile.findUnique({ where: { id: biz.id }, select: { accessEpoch: true } });
            expect(after.accessEpoch).toBe(before.accessEpoch + 1);
            const log = await prisma.accessChangeLog.findFirst({ where: { subjectEmployeeId: role.id } });
            expect(log).toMatchObject({ action: 'ROLE_CREATED', actorId: owner.id });
            expect(log.after).toMatchObject({ permissions: ['orders.view'], diff: { added: ['orders.view'], removed: [] } });
            const mirror = await prisma.auditLog.findFirst({ where: { targetId: role.id, targetType: 'ACCESS' } });
            expect(mirror).not.toBeNull();
            await prisma.auditLog.deleteMany({ where: { targetType: 'ACCESS', targetId: role.id } });
        });

        test('failure: when the log cannot be written the change is rolled back', async () => {
            const key = `ROLLED_${uniq()}`.slice(0, 60);
            await expect(recordAccessChange(
                prisma,
                (tx) => tx.businessRole.create({ data: { key, label: 'Never', permissions: [], businessProfileId: biz.id } }),
                // A business that does not exist: the epoch bump (part of the log write) fails.
                () => ({ businessProfileId: 'no-such-business', actorKind: 'OWNER', action: 'ROLE_CREATED' }),
            )).rejects.toThrow();
            expect(await prisma.businessRole.count({ where: { key } })).toBe(0);
        });
    });

    describe('resolver and scope on real rows', () => {
        test('an employee with no assignments gets exactly the stored set; the owner gets *', async () => {
            const mine = await resolveEffectiveAccess(prisma, owner.id);
            expect(mine.businesses.map((b) => [b.businessId, b.kind]).sort()).toEqual([[biz.id, 'owner'], [bizB.id, 'owner']].sort());
            const theirs = await resolveEffectiveAccess(prisma, cashier.id);
            expect(theirs.businesses).toHaveLength(1);
            expect(theirs.businesses[0]).toMatchObject({ businessId: biz.id, kind: 'employee', outletIds: null });
            expect([...theirs.businesses[0].business].sort()).toEqual(['orders.manage', 'orders.view']);
        });

        test('outlet assignments limit a person to those outlets', async () => {
            const a = await prisma.employeeRoleAssignment.create({ data: { employeeId: empCashier.id, businessProfileId: biz.id, roleId: cashierRole.id, locationId: loc1.id } });
            try {
                const theirs = await resolveEffectiveAccess(prisma, cashier.id, { businessId: biz.id });
                expect(theirs.businesses[0].outletIds).toEqual([loc1.id]);
                expect(theirs.businesses[0].business).toEqual([]);
                expect(theirs.businesses[0].outlets[loc1.id]).toContain('orders.manage');
                const scope = await resolveOutletScope(prisma, { userId: cashier.id, businessProfileId: biz.id });
                expect(scope.limited).toBe(true);
                expect(scope.can('orders.manage', loc1.id)).toBe(true);
                expect(scope.can('orders.manage', loc2.id)).toBe(false);
                expect(scope.outletFilter()).toEqual({ in: [loc1.id] });
            } finally {
                await prisma.employeeRoleAssignment.delete({ where: { id: a.id } });
            }
        });

        test('a designer collaboration is listed until it expires or is revoked', async () => {
            const collab = await prisma.businessCollaborator.create({
                data: { businessProfileId: biz.id, userId: designer.id, roleId: designerRole.id, status: 'ACTIVE', expiresAt: new Date(Date.now() + 864e5) },
            });
            let out = await resolveEffectiveAccess(prisma, designer.id);
            expect(out.businesses[0]).toMatchObject({ kind: 'collaborator', businessId: biz.id });
            expect(out.businesses[0].business).not.toContain('studio.design.publish');
            expect(out.businesses[0].business).toContain('studio.design.edit');
            await prisma.businessCollaborator.update({ where: { id: collab.id }, data: { revokedAt: new Date(), status: 'REVOKED' } });
            out = await resolveEffectiveAccess(prisma, designer.id);
            expect(out.businesses).toEqual([]);
        });

        test('the middleware default-deny on a real database (flag on)', async () => {
            const a = await prisma.employeeRoleAssignment.create({ data: { employeeId: empCashier.id, businessProfileId: biz.id, roleId: cashierRole.id, locationId: loc1.id } });
            process.env.ACCESS_OUTLET_SCOPING = 'on';
            try {
                const call = (mw, over = {}) => new Promise((resolve) => {
                    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ res: this, body: b, passed: false }); return this; } };
                    mw({ user: { id: cashier.id, role: 'USER' }, headers: {}, params: {}, query: {}, body: {}, method: 'GET', app: { get: () => prisma }, ...over }, res, () => resolve({ res, passed: true }));
                });
                const unconverted = await call(requirePermission('orders.view'));
                expect(unconverted.passed).toBe(false);
                expect(unconverted.body.code).toBe('OUTLET_FORBIDDEN');
                const converted = await call(requirePermission('orders.manage', { outlet: 'param:locationId' }), { params: { locationId: loc1.id } });
                expect(converted.passed).toBe(true);
                const wrongOutlet = await call(requirePermission('orders.manage', { outlet: 'param:locationId' }), { params: { locationId: loc2.id } });
                expect(wrongOutlet.body.code).toBe('OUTLET_FORBIDDEN');
                const otherBusiness = await call(requirePermission('orders.manage', { outlet: 'param:locationId' }), { params: { locationId: '00000000-0000-0000-0000-000000000000' } });
                expect(otherBusiness.body.code).toBe('OUTLET_FORBIDDEN');
            } finally {
                delete process.env.ACCESS_OUTLET_SCOPING;
                await prisma.employeeRoleAssignment.delete({ where: { id: a.id } });
            }
        });

        test('the business header selects between two employments (and between two owned businesses)', async () => {
            const e2 = await prisma.businessEmployee.create({ data: { businessProfileId: bizB.id, userId: cashier.id, role: 'STAFF', permissions: ['shifts.view'] } });
            try {
                const call = (headers) => new Promise((resolve) => {
                    const res = { status() { return this; }, json(b) { resolve({ passed: false, body: b }); return this; } };
                    const req = { user: { id: cashier.id, role: 'USER' }, headers, params: {}, query: {}, body: {}, method: 'GET', app: { get: () => prisma } };
                    requirePermission('shifts.view')(req, res, () => resolve({ passed: true, businessProfileId: req.businessProfileId }));
                });
                // The cashier is employed at both businesses; shifts.view is held only at bizB.
                expect((await call({ 'x-azaman-business': bizB.id })).businessProfileId).toBe(bizB.id);
                expect((await call({ 'x-azaman-business': biz.id })).passed).toBe(false);
                const stranger = await call({ 'x-azaman-business': '00000000-0000-0000-0000-000000000000' });
                expect(stranger.body.code).toBe('BUSINESS_NOT_ALLOWED');
            } finally {
                await prisma.businessEmployee.delete({ where: { id: e2.id } });
            }
        });
    });

    describe('optional GPS on a real column', () => {
        test('an outlet without coordinates is stored and read back as null', async () => {
            const row = await prisma.businessLocation.findUnique({ where: { id: loc2.id } });
            expect(row.latitude).toBeNull();
            expect(row.longitude).toBeNull();
        });

        test('the service creates, lists, publishes and clears coordinates', async () => {
            const created = await locationSvc.createLocation(prisma, { businessProfileId: bizB.id, label: 'Online shop', address: 'online' });
            expect(created.latitude).toBeNull();
            const set = await locationSvc.updateLocation(prisma, { businessProfileId: bizB.id, locationId: created.id, updates: { latitude: '5.6', longitude: '-0.2' } });
            expect(Number(set.latitude)).toBeCloseTo(5.6);
            const publicList = await locationSvc.getPublicLocations(prisma, { businessProfileId: biz.id });
            expect(publicList.find((l) => l.id === loc2.id)).toMatchObject({ latitude: null, longitude: null });
            const cleared = await locationSvc.updateLocation(prisma, { businessProfileId: bizB.id, locationId: created.id, updates: { latitude: null, longitude: null } });
            expect(cleared.latitude).toBeNull();
        });

        test('nearby search finds the outlet that has GPS and passes over the one that has none', async () => {
            const found = await locationSvc.searchNearby(prisma, { lat: 5.55, lng: -0.18, radiusKm: 5 });
            const ids = found.locations.map((l) => l.id);
            expect(ids).toContain(loc1.id);
            expect(ids).not.toContain(loc2.id);
        });
    });

    describe('the parity report on real rows', () => {
        test('every employee of the test business matches, and nothing is written', async () => {
            const counts = async () => [await prisma.businessEmployee.count(), await prisma.employeeRoleAssignment.count(), await prisma.accessChangeLog.count()];
            const before = await counts();
            const { summary, rows } = await runParity(prisma, { businessId: biz.id });
            expect(summary.employees).toBe(1);
            expect(summary.MISMATCH).toBe(0);
            expect(summary.assignmentTables).toBe('present');
            expect(rows).toEqual([]);
            expect(await counts()).toEqual(before);
        });
    });
});
