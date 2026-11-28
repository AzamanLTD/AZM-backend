// =============================================================================
// "Request bill" at a restaurant table (POST /api/dine-in/tabs/:tabId/request-bill).
//
// The customer at an OPEN tab asks for the bill; the business gets a
// DINE_IN_BILL_REQUESTED notification and every tab list carries
// billRequestedAt, so the waiter sees the table waiting. Asking again within
// two minutes answers the earlier request. Nothing about the tab's money moves.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const svc = require('../services/dineInBillRequestService');

const NOW = new Date('2026-11-28T19:00:00Z');

function fakePrisma({ tab, notifications = [] } = {}) {
    const notes = notifications.map((n) => ({ ...n }));
    const matches = (n, where) => {
        if (where.businessProfileId && n.businessProfileId !== where.businessProfileId) return false;
        if (where.type && n.type !== where.type) return false;
        if (where.metadata && where.metadata.path && n.metadata[where.metadata.path[0]] !== where.metadata.equals) return false;
        if (where.createdAt && where.createdAt.gte && n.createdAt < where.createdAt.gte) return false;
        return true;
    };
    return {
        notes,
        dineInTab: { findUnique: jest.fn(async () => tab || null) },
        businessProfile: { findUnique: jest.fn(async () => ({ id: tab ? tab.businessProfileId : 'bp-1', userId: 7 })) },
        businessNotification: {
            findFirst: jest.fn(async ({ where }) => notes.filter((n) => matches(n, where)).sort((a, b) => b.createdAt - a.createdAt)[0] || null),
            findMany: jest.fn(async ({ where }) => notes.filter((n) => matches(n, where)).sort((a, b) => b.createdAt - a.createdAt)),
            create: jest.fn(async ({ data }) => { const row = { id: `n${notes.length + 1}`, createdAt: NOW, ...data }; notes.push(row); return row; }),
        },
    };
}

const openTab = { id: 'tab-1', status: 'OPEN', customerId: 10, businessProfileId: 'bp-1', openedAt: new Date('2026-11-28T18:00:00Z'), table: { id: 't-4', label: '4' } };

test('the customer at an open tab asks; the business is notified with the table', async () => {
    const prisma = fakePrisma({ tab: openTab });
    const out = await svc.requestBill(prisma, { tabId: 'tab-1', customerId: 10, now: NOW });
    expect(out).toEqual({ success: true, requestedAt: NOW, alreadyRequested: false });
    expect(prisma.notes).toHaveLength(1);
    expect(prisma.notes[0]).toEqual(expect.objectContaining({
        businessProfileId: 'bp-1', type: 'DINE_IN_BILL_REQUESTED', title: 'Table 4 asks for the bill',
    }));
    expect(prisma.notes[0].metadata).toEqual(expect.objectContaining({ tabId: 'tab-1', tableLabel: '4' }));
});

test('asking again within two minutes answers the earlier request, without a second notice', async () => {
    const earlier = new Date(NOW.getTime() - 60 * 1000);
    const prisma = fakePrisma({ tab: openTab, notifications: [{ id: 'n0', businessProfileId: 'bp-1', type: 'DINE_IN_BILL_REQUESTED', metadata: { tabId: 'tab-1' }, createdAt: earlier }] });
    const out = await svc.requestBill(prisma, { tabId: 'tab-1', customerId: 10, now: NOW });
    expect(out).toEqual({ success: true, requestedAt: earlier, alreadyRequested: true });
    expect(prisma.businessNotification.create).not.toHaveBeenCalled();
});

test("someone else's tab reads as not found; a ready or closed bill is refused clearly", async () => {
    await expect(svc.requestBill(fakePrisma({ tab: openTab }), { tabId: 'tab-1', customerId: 99, now: NOW }))
        .rejects.toMatchObject({ httpStatus: 404 });
    await expect(svc.requestBill(fakePrisma({ tab: { ...openTab, status: 'FINALIZED' } }), { tabId: 'tab-1', customerId: 10, now: NOW }))
        .rejects.toMatchObject({ httpStatus: 409, code: 'BILL_READY' });
    await expect(svc.requestBill(fakePrisma({ tab: { ...openTab, status: 'CLOSED' } }), { tabId: 'tab-1', customerId: 10, now: NOW }))
        .rejects.toMatchObject({ httpStatus: 409, code: 'TAB_CLOSED' });
});

test('tab lists mark which open tables asked, since each tab opened', async () => {
    const asked = new Date('2026-11-28T18:30:00Z');
    const prisma = fakePrisma({ notifications: [
        { businessProfileId: 'bp-1', type: 'DINE_IN_BILL_REQUESTED', metadata: { tabId: 'tab-1' }, createdAt: asked },
        { businessProfileId: 'bp-1', type: 'DINE_IN_BILL_REQUESTED', metadata: { tabId: 'tab-old' }, createdAt: new Date('2026-11-27T12:00:00Z') },
    ] });
    const tabs = await svc.withBillRequests(prisma, [
        openTab,
        { id: 'tab-2', status: 'OPEN', businessProfileId: 'bp-1', openedAt: openTab.openedAt },
        { id: 'tab-3', status: 'FINALIZED', businessProfileId: 'bp-1', openedAt: openTab.openedAt },
    ]);
    expect(tabs.map((t) => [t.id, t.billRequestedAt])).toEqual([['tab-1', asked], ['tab-2', null], ['tab-3', null]]);
});

test('the notification type is valid for the business notification service', () => {
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('../services/bizNotificationService.js'), 'utf8');
    expect(src).toMatch(/DINE_IN_TYPES[\s\S]*'DINE_IN_BILL_REQUESTED'/);
    const schema = fs.readFileSync(require('path').join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
    expect(schema).toMatch(/enum BizNotifType \{[\s\S]*DINE_IN_BILL_REQUESTED[\s\S]*\}/);
    const installer = fs.readFileSync(require('path').join(__dirname, '..', 'infra', 'install-prod-drift-remediation.js'), 'utf8');
    expect(installer).toContain('ALTER TYPE "BizNotifType" ADD VALUE IF NOT EXISTS');
});
