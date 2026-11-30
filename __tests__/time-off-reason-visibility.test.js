// =============================================================================
// Time-off reasons are shown only to the person, the owner and approvers.
//
// GET /api/business-os/time-off is open to shifts.view, which every default
// role holds, so coworkers read each other's leave reasons (often medical or
// family). Now the reason stays for the person who asked, the owner (or a
// full-access admin) and holders of shifts.approve_timeoff; anyone else gets
// the request without it.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { TimeOffService } = require('../services/businessOS/timeOffService');
const { schemaCheckedPrisma } = require('./helpers/schemaCheckedPrisma');

const ROWS = [
    { id: 'r1', userId: 7, employeeId: 'e7', type: 'SICK', status: 'PENDING', reason: 'Hospital appointment', managerNote: 'Get well soon', employee: { id: 'e7' } },
    { id: 'r2', userId: 8, employeeId: 'e8', type: 'PERSONAL', status: 'PENDING', reason: 'Family matter', managerNote: 'Approved; take care of your mother', employee: { id: 'e8' } },
];
const db = () => schemaCheckedPrisma({ timeOffRequest: { findMany: async () => ROWS.map((r) => ({ ...r })) } });
const list = (viewer) => new TimeOffService(db()).getTimeOffRequests('biz', {}, { viewer });

describe('GET /time-off reasons', () => {
    test('a coworker sees their own reason and not the others\'', async () => {
        const rows = await list({ userId: 7, permissions: ['shifts.view'] });
        expect(rows.find((r) => r.id === 'r1').reason).toBe('Hospital appointment');
        expect(rows.find((r) => r.id === 'r2')).not.toHaveProperty('reason');
        expect(rows.find((r) => r.id === 'r2').type).toBe('PERSONAL');
    });

    test.each([
        ['the owner', ['*']],
        ['an approver', ['shifts.view', 'shifts.approve_timeoff']],
    ])('%s sees every reason', async (_who, permissions) => {
        const rows = await list({ userId: 1, permissions });
        expect(rows.map((r) => r.reason)).toEqual(['Hospital appointment', 'Family matter']);
    });

    // The manager's note on the decision often repeats or answers the reason.
    test('a coworker sees the manager\'s note on their own request only', async () => {
        const rows = await list({ userId: 7, permissions: ['shifts.view'] });
        expect(rows.find((r) => r.id === 'r1').managerNote).toBe('Get well soon');
        expect(rows.find((r) => r.id === 'r2')).not.toHaveProperty('managerNote');
    });

    test.each([
        ['the owner', ['*']],
        ['an approver', ['shifts.view', 'shifts.approve_timeoff']],
    ])('%s sees every manager\'s note', async (_who, permissions) => {
        const rows = await list({ userId: 1, permissions });
        expect(rows.map((r) => r.managerNote)).toEqual(['Get well soon', 'Approved; take care of your mother']);
    });
});

describe('GET /dashboard/at-risk pending time-off', () => {
    // The alert list is open to analytics.view; its time-off alert showed the
    // first 60 characters of each pending request's reason.
    async function atRisk(permissions) {
        const router = require('../routes/businessOSRoutes');
        const layer = router.stack.find((l) => l.route && l.route.path === '/dashboard/at-risk' && l.route.methods.get);
        const handler = layer.route.stack[layer.route.stack.length - 1].handle;
        const asked = [];
        const prisma = schemaCheckedPrisma({
            businessProfile: { findFirst: async () => ({ id: 'biz', userId: 99 }) },
            timeOffRequest: {
                findMany: async (args) => {
                    asked.push(args.select);
                    return [{ id: 'r1', type: 'SICK', startDate: new Date('2026-12-01T00:00:00Z'), isEmergency: false, ...(args.select.reason ? { reason: 'Hospital appointment' } : {}) }];
                },
            },
        });
        let body;
        await handler({
            query: {}, user: { id: 7 }, resolvedPermissions: permissions,
            app: { get: (k) => (k === 'prisma' ? prisma : null) },
        }, { status() { return this; }, json(b) { body = b; return this; } });
        return { item: body.items.find((i) => i.type === 'TIME_OFF_PENDING'), asked };
    }

    test('an analytics viewer who does not decide time off gets the start date, and the reason is not read', async () => {
        const { item, asked } = await atRisk(['analytics.view']);
        expect(item.subtitle).not.toContain('Hospital');
        expect(item.subtitle).toMatch(/^Starting /);
        expect(asked[0]).not.toHaveProperty('reason');
    });

    test.each([['an approver', ['analytics.view', 'shifts.approve_timeoff']], ['the owner', ['*']]])('%s sees the reason', async (_who, permissions) => {
        const { item } = await atRisk(permissions);
        expect(item.subtitle).toBe('Hospital appointment');
    });
});

test('GET /time-off sends the viewer to the service', async () => {
    const router = require('../routes/businessOSRoutes');
    const layer = router.stack.find((l) => l.route && l.route.path === '/time-off' && l.route.methods.get);
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    const prisma = schemaCheckedPrisma({
        businessProfile: { findFirst: async () => ({ id: 'biz', userId: 99 }) },
        timeOffRequest: { findMany: async () => ROWS.map((r) => ({ ...r })) },
    });
    let body;
    await handler({
        query: {}, user: { id: 7 }, resolvedPermissions: ['shifts.view'],
        app: { get: (k) => (k === 'prisma' ? prisma : null) },
    }, { status() { return this; }, json(b) { body = b; return this; } });
    expect(body.requests.find((r) => r.id === 'r2')).not.toHaveProperty('reason');
    expect(body.requests.find((r) => r.id === 'r1').reason).toBe('Hospital appointment');
});
