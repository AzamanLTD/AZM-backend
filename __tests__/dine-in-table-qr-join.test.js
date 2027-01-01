// =============================================================================
// Table QR dine-in.
//
// POST /api/dine-in/tables/:token/join — a customer scans the QR code on a
// restaurant table and opens (or rejoins) their tab there.
// GET  /api/business-os/restaurant/tables/:id/qr and POST .../qr/rotate — staff
// read and rotate the table's code.
// PATCH /api/business/profile and the public profile reads — the owner's
// selfServiceDineIn / acceptsReservations switches.
//
// Prisma is an in-memory fake. Its $transaction runs one callback at a time,
// standing in for the table row lock and advisory lock the join takes, and
// dineInTab.create enforces the one-active-tab-per-table index
// (DineInTab_active_tab_per_table_key) with P2002, as PostgreSQL does.
// =============================================================================

jest.mock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const ctrl = require('../controllers/dineInController');
const tableScan = require('../services/dineInTableScanService');

const TOKEN = 'A'.repeat(16) + 'b-_9'.repeat(4); // 32 base64url characters
const CUSTOMER = 10;
const OTHER_CUSTOMER = 11;

const p2002 = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });

function fakePrisma({
    business = {},
    table = {},
    location = {},
    tabs = [],
} = {}) {
    const biz = {
        id: 'bp-1', bizId: 'BIZ-000000001', businessName: 'Chop Bar', logoUrl: null, userId: 7,
        isSuspended: false, isPausedByOwner: false, kybStatus: 'VERIFIED', selfServiceDineIn: true,
        ...business,
    };
    const loc = { id: 'loc-1', isActive: true, businessProfileId: biz.id, ...location };
    const tbl = { id: 'table-4', label: 'Table 4', isActive: true, locationId: loc.id, scanToken: TOKEN, ...table };
    const state = { tabs: tabs.map((t) => ({ openedAt: new Date(), items: [], ...t })), notifications: [], seq: 0 };

    const matchTab = (t, where = {}) => {
        if (where.id && t.id !== where.id) return false;
        if (where.tableId && t.tableId !== where.tableId) return false;
        if (where.businessProfileId && t.businessProfileId !== where.businessProfileId) return false;
        if (where.customerId !== undefined && t.customerId !== where.customerId) return false;
        if (typeof where.status === 'string' && t.status !== where.status) return false;
        if (where.status && where.status.not && t.status === where.status.not) return false;
        if (where.status && where.status.notIn && where.status.notIn.includes(t.status)) return false;
        if (where.status && where.status.in && !where.status.in.includes(t.status)) return false;
        return true;
    };
    const tableView = () => ({ ...tbl, location: { ...loc, businessProfile: { ...biz } } });

    let chain = Promise.resolve();
    const prisma = {
        state,
        businessTable: {
            findUnique: jest.fn(async ({ where }) => {
                if (where.scanToken !== undefined) return where.scanToken === tbl.scanToken ? tableView() : null;
                return where.id === tbl.id ? tableView() : null;
            }),
            findFirst: jest.fn(async ({ where }) => {
                if (where.id !== tbl.id) return null;
                if (where.location && where.location.businessProfileId !== loc.businessProfileId) return null;
                return { ...tbl };
            }),
            updateMany: jest.fn(async ({ where, data }) => {
                if (where.id !== tbl.id) return { count: 0 };
                if (Object.prototype.hasOwnProperty.call(where, 'scanToken') && tbl.scanToken !== where.scanToken) return { count: 0 };
                Object.assign(tbl, data);
                return { count: 1 };
            }),
        },
        dineInTab: {
            findFirst: jest.fn(async ({ where }) => {
                const rows = state.tabs.filter((t) => matchTab(t, where));
                return rows.sort((a, b) => b.openedAt - a.openedAt)[0] || null;
            }),
            findUnique: jest.fn(async ({ where }) => {
                const t = state.tabs.find((row) => row.id === where.id);
                return t ? { ...t, businessProfile: { id: t.businessProfileId, businessName: biz.businessName, logoUrl: null } } : null;
            }),
            create: jest.fn(async ({ data }) => {
                if (data.tableId && state.tabs.some((t) => t.tableId === data.tableId && t.status !== 'CLOSED')) throw p2002();
                state.seq += 1;
                const row = { id: `tab-new-${state.seq}`, openedAt: new Date(Date.now() + state.seq), items: [], ...data };
                state.tabs.push(row);
                return { id: row.id };
            }),
        },
        businessProfile: {
            findUnique: jest.fn(async () => ({ ...biz })),
        },
        businessNotification: {
            findMany: jest.fn(async () => []),
            create: jest.fn(async ({ data }) => { const row = { id: `n${state.notifications.length + 1}`, createdAt: new Date(), ...data }; state.notifications.push(row); return row; }),
        },
        $queryRawUnsafe: jest.fn(async () => [{ locked: '' }]),
        $transaction: jest.fn((fn) => {
            // One transaction at a time: the locks the join takes.
            const run = chain.then(() => fn(prisma));
            chain = run.catch(() => null);
            return run;
        }),
    };
    return prisma;
}

const callJoin = async (prisma, { token = TOKEN, userId = CUSTOMER, body } = {}) => {
    let status = 200; let payload = null;
    const emitted = [];
    const io = { to: (room) => ({ emit: (event, body) => emitted.push({ room, event, body }) }) };
    await ctrl.joinTable(
        { body, params: { token }, user: { id: userId }, app: { get: (k) => (k === 'prisma' ? prisma : (k === 'io' ? io : undefined)) } },
        { status(c) { status = c; return this; }, json(p) { payload = p; return this; } },
    );
    return { status, payload, emitted };
};

describe('Presence at a restaurant', () => {
    const visit = { businessProfileId: 'bp-1', locationId: 'loc-1' };
    const body = { presenceSessionId: 'session-1', tableLabel: '4' };
    const own = { ...visit, tableId: 'table-4', id: 'own', customerId: CUSTOMER, status: 'OPEN' };

    test.each([[null], [{ ...visit, locationId: 'other' }], [{ ...visit, businessProfileId: 'other' }]])(
        'expired or mismatched visits stop before the kitchen write', async session => {
            const db = restaurant([own], session ? [session] : []);
            db.$queryRawUnsafe.mockResolvedValueOnce([own]);
            const { addCustomerItem } = require('../services/dineInTabMutationService');
            await expect(addCustomerItem(db, {
                tabId: own.id, customerId: CUSTOMER, productId: 'dish', quantity: 1, ...body,
            })).rejects.toMatchObject({ code: 'PRESENCE_REQUIRED' });
            expect(db.$queryRaw).toHaveBeenCalledTimes(1);
        },
    );

    function restaurant(tabs = [own], sessions = [visit]) {
        const db = fakePrisma({ tabs });
        db.$queryRawUnsafe.mockResolvedValue([{ enabled: true }]);
        db.$queryRaw = jest.fn(async (parts, version, id, user) => {
            expect(parts.join('?')).toContain('s."expiresAt" > clock_timestamp()');
            expect(parts.join('?')).toContain('s."endedAt" IS NULL');
            expect(parts.join('?')).toContain('b."retiredAt" IS NULL');
            expect(parts.join('?')).toContain("s.role = 'CUSTOMER' AND s.method = 'BEACON' AND s.signal = 'BEACON'");
            return version >= 1 && id === body.presenceSessionId && user === CUSTOMER ? sessions : [];
        });
        db.dineInTab.findMany = jest.fn(async ({ where }) => {
            const table = await db.businessTable.findUnique({ where: { id: own.tableId } });
            if (!where.table.label.in.includes(table.label) || where.table.locationId !== table.locationId) return [];
            return tabs.filter(t => t.customerId === where.customerId && t.status === where.status &&
                t.businessProfileId === where.businessProfileId && t.locationId === where.locationId &&
                t.tableId === table.id && (t.reservationId ?? null) === where.reservationId)
                .map(t => ({ id: t.id, table }));
        });
        return db;
    }

    async function confirm(prisma, input = body) {
        let status = 200; let payload;
        await ctrl.confirmTable({ prisma, user: { id: CUSTOMER }, body: input }, {
            status(c) { status = c; return this; }, json(p) { payload = p; },
        });
        return { status, payload };
    }

    test('a QR visit at the correct branch can open a tab', async () => {
        const db = restaurant([]);
        expect((await callJoin(db, { body })).status).toBe(201);
        expect(db.dineInTab.create).toHaveBeenCalledTimes(1);
    });

    test.each([[], [{ ...visit, locationId: 'other' }], [{ ...visit, businessProfileId: 'other' }]].map(rows => [rows]))(
        'a missing or mismatched beacon visit refuses QR before any tab mutation: %j', async rows => {
            const db = restaurant([], rows);
            expect((await callJoin(db, { body })).payload.code).toBe('PRESENCE_REQUIRED');
            expect(db.dineInTab.create).not.toHaveBeenCalled();
            expect(db.dineInTab.findFirst).not.toHaveBeenCalled();
        },
    );

    test('a different caller, disabled Presence or an explicit null cannot skip the check', async () => {
        const db = restaurant([]);
        expect((await callJoin(db, { body, userId: OTHER_CUSTOMER })).status).toBe(409);
        expect((await callJoin(db, { body: { presenceSessionId: null } })).status).toBe(409);
        db.$queryRawUnsafe.mockResolvedValue([{ enabled: false }]);
        expect((await callJoin(db, { body })).status).toBe(409);
        expect((await confirm(db)).status).toBe(409);
        expect(db.dineInTab.create).not.toHaveBeenCalled();
    });

    test('a typed number resolves the caller’s existing table without opening another', async () => {
        const db = restaurant();
        const out = await confirm(db);
        expect(out.status).toBe(200);
        expect(out.payload.tab).toMatchObject(own);
        expect(db.dineInTab.create).not.toHaveBeenCalled();
    });

    test.each([{ customerId: OTHER_CUSTOMER }, { status: 'FINALIZED' }, { reservationId: 'stay' },
        { locationId: 'other' }, { businessProfileId: 'other' }])('manual lookup cannot access %j', async change => {
        const db = restaurant([{ ...own, ...change }]);
        const out = await confirm(db);
        expect(out.payload.code).toBe('TABLE_NOT_CONFIRMED');
        expect(out.payload.tab).toBeUndefined();
        expect(db.dineInTab.create).not.toHaveBeenCalled();
    });

    test('both the visit and a matching label are required and ambiguous results fail closed', async () => {
        const db = restaurant([own, { ...own, id: 'other' }]);
        expect((await confirm(db)).status).toBe(409);
        expect((await confirm(db, { ...body, tableLabel: '5' })).status).toBe(409);
        expect((await confirm(db, { ...body, tableLabel: '' })).status).toBe(400);
        expect((await confirm(db, { tableLabel: '4' })).status).toBe(409);
        expect(db.dineInTab.create).not.toHaveBeenCalled();
    });
});

describe('POST /api/dine-in/tables/:token/join', () => {
    test('an unknown token is 404 TABLE_NOT_FOUND, and opens nothing', async () => {
        const prisma = fakePrisma();
        const out = await callJoin(prisma, { token: 'Z'.repeat(32) });
        expect(out.status).toBe(404);
        expect(out.payload).toEqual(expect.objectContaining({ success: false, code: 'TABLE_NOT_FOUND' }));
        expect(prisma.dineInTab.create).not.toHaveBeenCalled();
    });

    test('a malformed token is 404 TABLE_NOT_FOUND without a database read', async () => {
        const prisma = fakePrisma();
        for (const token of ['table-4', 'short', `${TOKEN}x`, 'A'.repeat(31) + '!']) {
            const out = await callJoin(prisma, { token });
            expect(out.status).toBe(404);
            expect(out.payload.code).toBe('TABLE_NOT_FOUND');
        }
        expect(prisma.businessTable.findUnique).not.toHaveBeenCalled();
    });

    test('the business has table QR ordering off: 403 SELF_SERVICE_OFF', async () => {
        const prisma = fakePrisma({ business: { selfServiceDineIn: false } });
        const out = await callJoin(prisma);
        expect(out.status).toBe(403);
        expect(out.payload.code).toBe('SELF_SERVICE_OFF');
        expect(prisma.dineInTab.create).not.toHaveBeenCalled();
    });

    test('the staff open-tab refusals apply: suspended, KYB not verified, paused, table or branch inactive', async () => {
        const cases = [
            [{ business: { isSuspended: true } }, 403, 'BUSINESS_SUSPENDED'],
            [{ business: { kybStatus: 'PENDING' } }, 403, 'KYB_REQUIRED'],
            [{ business: { isPausedByOwner: true } }, 403, 'BUSINESS_PAUSED'],
            [{ table: { isActive: false } }, 409, 'TABLE_UNAVAILABLE'],
            [{ location: { isActive: false } }, 409, 'TABLE_UNAVAILABLE'],
        ];
        for (const [setup, status, code] of cases) {
            const prisma = fakePrisma(setup);
            const out = await callJoin(prisma);
            expect([out.status, out.payload.code]).toEqual([status, code]);
            expect(prisma.dineInTab.create).not.toHaveBeenCalled();
        }
    });

    test('a new tab: cedi, customer-opened, at this table; 201 with the GET /tabs/:tabId shape', async () => {
        const prisma = fakePrisma();
        const out = await callJoin(prisma);
        expect(out.status).toBe(201);
        expect(out.payload.success).toBe(true);
        expect(out.payload.created).toBe(true);
        expect(prisma.dineInTab.create).toHaveBeenCalledTimes(1);
        expect(prisma.dineInTab.create.mock.calls[0][0].data).toEqual({
            businessProfileId: 'bp-1',
            customerId: CUSTOMER,
            locationId: 'loc-1',
            tableId: 'table-4',
            status: 'OPEN',
            currency: 'GHS',
            openedVia: 'TABLE_QR',
        });
        const { tab } = out.payload;
        expect(tab).toEqual(expect.objectContaining({
            id: 'tab-new-1',
            status: 'OPEN',
            currency: 'GHS',
            openedVia: 'TABLE_QR',
            customerId: CUSTOMER,
            billRequestedAt: null,
        }));
        // The same joins GET /tabs/:tabId adds.
        expect(tab.table).toEqual(expect.objectContaining({ id: 'table-4', label: 'Table 4' }));
        expect(tab.businessProfile).toEqual(expect.objectContaining({ id: 'bp-1', bizId: 'BIZ-000000001', businessName: 'Chop Bar' }));
        // No USDC amount is written for a cedi tab.
        expect(prisma.dineInTab.create.mock.calls[0][0].data).not.toHaveProperty('subtotalUsdc');
        // The waiter hears about it, and the customer's socket too.
        expect(prisma.state.notifications).toHaveLength(1);
        expect(prisma.state.notifications[0]).toEqual(expect.objectContaining({
            businessProfileId: 'bp-1', type: 'DINE_IN_TAB_OPENED',
        }));
        expect(prisma.state.notifications[0].metadata).toEqual(expect.objectContaining({
            tabId: 'tab-new-1', openedVia: 'TABLE_QR', tableId: 'table-4', tableLabel: 'Table 4',
        }));
        expect(out.emitted).toEqual(expect.arrayContaining([
            expect.objectContaining({ room: `user_${CUSTOMER}`, event: 'dine_in_tab_opened' }),
        ]));
    });

    test('the customer already has a tab at this table: it is returned (200), nothing opened', async () => {
        // Floor-plan states too: a waiter tapping "Seated" must not lock the
        // customer out of their own tab.
        for (const status of ['OPEN', 'FINALIZED', 'SEATED', 'ORDERED', 'BILLING']) {
            const prisma = fakePrisma({ tabs: [{ id: 'tab-mine', businessProfileId: 'bp-1', customerId: CUSTOMER, tableId: 'table-4', locationId: 'loc-1', status, currency: 'GHS' }] });
            const out = await callJoin(prisma);
            expect(out.status).toBe(200);
            expect(out.payload.created).toBe(false);
            expect(out.payload.tab.id).toBe('tab-mine');
            expect(out.payload.tab.status).toBe(status);
            expect(prisma.dineInTab.create).not.toHaveBeenCalled();
            expect(prisma.state.notifications).toHaveLength(0);
        }
    });

    test("someone else's tab at the table: 409 TABLE_OCCUPIED", async () => {
        const prisma = fakePrisma({ tabs: [{ id: 'tab-theirs', businessProfileId: 'bp-1', customerId: OTHER_CUSTOMER, tableId: 'table-4', status: 'OPEN' }] });
        const out = await callJoin(prisma);
        expect(out.status).toBe(409);
        expect(out.payload.code).toBe('TABLE_OCCUPIED');
        // The other guest's tab id is not given away.
        expect(out.payload).not.toHaveProperty('tabId');
        expect(prisma.dineInTab.create).not.toHaveBeenCalled();
    });

    test('a walk-in or uncleared tab holds the table: 409 TABLE_OCCUPIED', async () => {
        const prisma = fakePrisma({ tabs: [{ id: 'tab-walkin', businessProfileId: 'bp-1', customerId: null, guestLabel: 'Table 4', tableId: 'table-4', status: 'SEATED' }] });
        const out = await callJoin(prisma);
        expect([out.status, out.payload.code]).toEqual([409, 'TABLE_OCCUPIED']);
    });

    test('an open tab at another table of the same business: 409 OPEN_TAB_ELSEWHERE with that tab id', async () => {
        for (const status of ['OPEN', 'SEATED']) {
            const prisma = fakePrisma({ tabs: [{ id: 'tab-other-table', businessProfileId: 'bp-1', customerId: CUSTOMER, tableId: 'table-9', status }] });
            const out = await callJoin(prisma);
            expect(out.status).toBe(409);
            expect(out.payload).toEqual(expect.objectContaining({ code: 'OPEN_TAB_ELSEWHERE', tabId: 'tab-other-table' }));
            expect(prisma.dineInTab.create).not.toHaveBeenCalled();
        }
    });

    test('a closed tab at the table does not hold it: a new tab is opened', async () => {
        const prisma = fakePrisma({ tabs: [{ id: 'tab-old', businessProfileId: 'bp-1', customerId: CUSTOMER, tableId: 'table-4', status: 'CLOSED' }] });
        const out = await callJoin(prisma);
        expect(out.status).toBe(201);
        expect(out.payload.tab.id).toBe('tab-new-1');
    });

    test('double tap: two joins at once open ONE tab and both answer with it', async () => {
        const prisma = fakePrisma();
        const [a, b] = await Promise.all([callJoin(prisma), callJoin(prisma)]);
        expect(prisma.state.tabs.filter((t) => t.status !== 'CLOSED')).toHaveLength(1);
        expect(prisma.dineInTab.create).toHaveBeenCalledTimes(1);
        expect(a.payload.tab.id).toBe(b.payload.tab.id);
        expect([a.status, b.status].sort()).toEqual([200, 201]);
        expect([a.payload.created, b.payload.created].sort()).toEqual([false, true]);
    });

    test('a lost create race on the active-tab index converges on the caller\'s own tab', async () => {
        const prisma = fakePrisma();
        // The table looked free inside the transaction, but another request
        // committed this customer's tab first: the insert meets the index.
        prisma.dineInTab.findFirst
            .mockImplementationOnce(async () => null)
            .mockImplementationOnce(async () => null);
        prisma.dineInTab.create.mockImplementationOnce(async () => {
            prisma.state.tabs.push({ id: 'tab-winner', businessProfileId: 'bp-1', customerId: CUSTOMER, tableId: 'table-4', status: 'OPEN', openedAt: new Date(), items: [] });
            throw p2002();
        });
        const out = await callJoin(prisma);
        expect(out.status).toBe(200);
        expect(out.payload).toEqual(expect.objectContaining({ success: true, created: false }));
        expect(out.payload.tab.id).toBe('tab-winner');
    });

    test('a lost create race to another guest is 409 TABLE_OCCUPIED', async () => {
        const prisma = fakePrisma();
        prisma.dineInTab.findFirst
            .mockImplementationOnce(async () => null)
            .mockImplementationOnce(async () => null);
        prisma.dineInTab.create.mockImplementationOnce(async () => {
            prisma.state.tabs.push({ id: 'tab-theirs', businessProfileId: 'bp-1', customerId: OTHER_CUSTOMER, tableId: 'table-4', status: 'OPEN', openedAt: new Date(), items: [] });
            throw p2002();
        });
        const out = await callJoin(prisma);
        expect([out.status, out.payload.code]).toEqual([409, 'TABLE_OCCUPIED']);
    });

    test('an unexpected failure is a generic 500 without database text', async () => {
        const prisma = fakePrisma();
        prisma.businessTable.findUnique.mockRejectedValueOnce(new Error('connection terminated: secret host'));
        const out = await callJoin(prisma);
        expect(out.status).toBe(500);
        expect(JSON.stringify(out.payload)).not.toContain('secret host');
    });

    test('the route is customer-side (protect only), separate from the staff tab routes', () => {
        const src = fs.readFileSync(path.join(__dirname, '../routes/dineInRoutes.js'), 'utf-8');
        expect(src).toMatch(/router\.post\('\/tables\/:token\/join',\s+protect, ctrl\.joinTable\);/);
        // The /api/dine-in mount carries the per-person general limiter.
        const mount = fs.readFileSync(path.join(__dirname, '../src/routes/index.js'), 'utf-8');
        expect(mount).toMatch(/app\.use\('\/api\/dine-in', generalLimiter,/);
    });
});

describe('a customer-opened tab takes customer items', () => {
    test('POST /tabs/:tabId/customer-items prices a cedi line for the tab owner and refuses anyone else', async () => {
        const mutation = require('../services/dineInTabMutationService');
        const priceService = require('../services/businessPriceService');
        const spy = jest.spyOn(priceService, 'resolveEffectiveGhsPrices')
            .mockImplementation(async () => new Map([['p1', { amountExact: '25.50' }]]));
        // Kitchen routing has its own tests (kitchen-routing.pg.test.js): here
        // the line's ticket is a stub, and nothing is announced.
        const kitchenRouting = require('../services/businessOS/kitchenRoutingService');
        const ticketSpy = jest.spyOn(kitchenRouting, 'ticketForTabLine').mockImplementation(async () => 'ticket-1');
        const announceSpy = jest.spyOn(kitchenRouting, 'announce').mockImplementation(async () => undefined);
        // The row the tab lock reads for a customer-opened tab.
        const tab = { id: 'tab-qr', businessProfileId: 'bp-1', locationId: 'loc-1', customerId: CUSTOMER, status: 'OPEN', currency: 'GHS' };
        const tx = {
            $queryRawUnsafe: jest.fn(async () => [{ ...tab }]),
            businessProduct: {
                findFirst: jest.fn(async () => ({ id: 'p1', name: 'Jollof', priceUsdc: '2', variants: null, modifierGroups: null })),
                // The sold-out and serving-window check (menuAvailabilityService):
                // the dish is available, in a section with no serving window.
                findMany: jest.fn(async () => [{ id: 'p1', isAvailable: true, catalogSection: null }]),
            },
            dineInTabItem: { create: jest.fn(async ({ data }) => ({ id: 'line-1', ...data })) },
        };
        const prisma = { $transaction: async (fn) => fn(tx) };
        try {
            const item = await mutation.addCustomerItem(prisma, { tabId: 'tab-qr', customerId: CUSTOMER, productId: 'p1', selection: {}, quantity: 2 });
            expect(item).toEqual(expect.objectContaining({
                dineInTabId: 'tab-qr', addedBy: CUSTOMER, quantity: 2,
                unitPriceGhs: '25.50', lineTotalGhs: '51.00', unitPriceUsdc: 0, lineTotalUsdc: 0,
            }));
            await expect(mutation.addCustomerItem(prisma, { tabId: 'tab-qr', customerId: OTHER_CUSTOMER, productId: 'p1', selection: {}, quantity: 1 }))
                .rejects.toThrow(/Not authorized/);
        } finally {
            spy.mockRestore();
            ticketSpy.mockRestore();
            announceSpy.mockRestore();
        }
    });

    test("staff see customer-opened tabs in GET /tabs: the business's OPEN and FINALIZED tabs, however opened", async () => {
        const DineInService = require('../services/marketplace/dineInService');
        const findMany = jest.fn(async () => []);
        await new DineInService({ dineInTab: { findMany } }).getBusinessTabs('bp-1');
        expect(findMany.mock.calls[0][0].where).toEqual({ businessProfileId: 'bp-1', status: { in: ['OPEN', 'FINALIZED'] } });
    });
});

describe('staff: the table QR code', () => {
    test('GET issues a random token on first read and returns the https://azaman.tech/t/<token> payload', async () => {
        const prisma = fakePrisma({ table: { scanToken: null } });
        const qr = await tableScan.getTableQr(prisma, { businessProfileId: 'bp-1', tableId: 'table-4' });
        expect(qr.tableId).toBe('table-4');
        expect(qr.label).toBe('Table 4');
        expect(qr.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(qr.url).toBe(`https://azaman.tech/t/${qr.token}`);
        // Not derived from the table id.
        expect(qr.token).not.toContain('table-4');
        // Issued only where none exists, so two staff reading at once agree.
        expect(prisma.businessTable.updateMany.mock.calls[0][0].where).toEqual({ id: 'table-4', scanToken: null });
        // A second read returns the same token.
        const again = await tableScan.getTableQr(prisma, { businessProfileId: 'bp-1', tableId: 'table-4' });
        expect(again.token).toBe(qr.token);
        expect(prisma.businessTable.updateMany).toHaveBeenCalledTimes(1);
    });

    test('tokens are unguessable: distinct and random across many issues', () => {
        const seen = new Set();
        for (let i = 0; i < 500; i += 1) seen.add(tableScan.newScanToken());
        expect(seen.size).toBe(500);
        for (const t of seen) expect(tableScan.isWellFormedToken(t)).toBe(true);
    });

    test("another business's table is 404 TABLE_NOT_FOUND", async () => {
        const prisma = fakePrisma();
        await expect(tableScan.getTableQr(prisma, { businessProfileId: 'bp-other', tableId: 'table-4' }))
            .rejects.toMatchObject({ httpStatus: 404, code: 'TABLE_NOT_FOUND' });
        await expect(tableScan.rotateTableQr(prisma, { businessProfileId: 'bp-other', tableId: 'table-4' }))
            .rejects.toMatchObject({ httpStatus: 404, code: 'TABLE_NOT_FOUND' });
        expect(prisma.businessTable.updateMany).not.toHaveBeenCalled();
    });

    test('rotate replaces the token: the old code stops joining, the new one joins', async () => {
        const prisma = fakePrisma();
        const rotated = await tableScan.rotateTableQr(prisma, { businessProfileId: 'bp-1', tableId: 'table-4' });
        expect(rotated.token).not.toBe(TOKEN);
        expect(rotated.url).toBe(`https://azaman.tech/t/${rotated.token}`);
        expect(rotated.previousTokenRetired).toBe(true);

        const old = await callJoin(prisma, { token: TOKEN });
        expect([old.status, old.payload.code]).toEqual([404, 'TABLE_NOT_FOUND']);
        const fresh = await callJoin(prisma, { token: rotated.token });
        expect(fresh.status).toBe(201);
    });

    test('a token collision on the unique index is retried with a new token', async () => {
        const prisma = fakePrisma();
        prisma.businessTable.updateMany.mockRejectedValueOnce(p2002());
        const rotated = await tableScan.rotateTableQr(prisma, { businessProfileId: 'bp-1', tableId: 'table-4' });
        expect(rotated.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(prisma.businessTable.updateMany).toHaveBeenCalledTimes(2);
    });

    test('both staff routes need restaurant.tables.manage, like table management; rotate is audited', () => {
        const src = fs.readFileSync(path.join(__dirname, '../routes/businessOSRoutes.js'), 'utf-8');
        expect(src).toContain("router.get('/restaurant/tables/:id/qr', requirePermission('restaurant.tables.manage')");
        expect(src).toContain("router.post('/restaurant/tables/:id/qr/rotate', requirePermission('restaurant.tables.manage')");
        expect(src).toContain("action: 'TABLE_QR_ROTATED'");
    });

    test('table lists leave the token out', () => {
        const src = fs.readFileSync(path.join(__dirname, '../services/businessLocationService.js'), 'utf-8');
        expect((src.match(/omit: TABLE_TOKEN_OMIT/g) || []).length).toBe(5);
    });
});

describe('the owner switches', () => {
    const businessService = require('../services/businessService');

    const profileTx = (profile) => {
        const updates = [];
        const tx = {
            $queryRaw: jest.fn(async () => [{ id: profile.id }]),
            businessProfile: {
                findUnique: jest.fn(async () => ({ ...profile })),
                update: jest.fn(async ({ data }) => { updates.push(data); return { ...profile, ...data }; }),
            },
        };
        return { prisma: { $transaction: async (fn) => fn(tx) }, updates };
    };
    const base = { id: 'bp-1', category: 'FOOD_BEVERAGE', offeredCategories: [], businessMeta: null, selfServiceDineIn: false, acceptsReservations: false };

    test('PATCH /profile sets selfServiceDineIn and acceptsReservations', async () => {
        const { prisma, updates } = profileTx(base);
        const out = await businessService.updateBusinessProfile(prisma, {
            businessProfileId: 'bp-1', userId: 7, updates: { selfServiceDineIn: true, acceptsReservations: true },
        });
        expect(updates[0]).toEqual({ selfServiceDineIn: true, acceptsReservations: true });
        expect(out).toEqual(expect.objectContaining({ selfServiceDineIn: true, acceptsReservations: true }));
    });

    test('anything but a boolean is refused (400 validation), nothing written', async () => {
        for (const value of ['true', 1, null, {}]) {
            const { prisma, updates } = profileTx(base);
            await expect(businessService.updateBusinessProfile(prisma, {
                businessProfileId: 'bp-1', userId: 7, updates: { selfServiceDineIn: value },
            })).rejects.toMatchObject({ name: 'ProfileValidationError' });
            expect(updates).toHaveLength(0);
        }
        const { businessUpdateSchema } = require('../services/validation/businessSchemas');
        expect(businessUpdateSchema.safeParse({ acceptsReservations: 'yes' }).success).toBe(false);
        expect(businessUpdateSchema.safeParse({ acceptsReservations: false, selfServiceDineIn: true }).success).toBe(true);
    });

    test('GET /api/business/:bizId publishes both switches as booleans on `business`', async () => {
        jest.resetModules();
        jest.doMock('../src/config/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
        jest.doMock('../services/businessService', () => ({
            getBusinessProfile: jest.fn(async () => ({ id: 'bp-1', bizId: 'BIZ-1', isSuspended: false, selfServiceDineIn: true })),
        }));
        jest.doMock('../services/marketplace/businessStoryStateService', () => ({ attachStoryState: jest.fn(async () => {}) }));
        const businessCtrl = require('../controllers/businessController');
        let payload = null; let status = 200;
        await businessCtrl.getBusinessByBizId(
            { params: { bizId: 'BIZ-1' }, app: { get: () => ({}) } },
            { status(c) { status = c; return this; }, json(p) { payload = p; return this; } },
        );
        expect(status).toBe(200);
        expect(payload.business.selfServiceDineIn).toBe(true);
        // Absent reads as false, never undefined.
        expect(payload.business.acceptsReservations).toBe(false);
        jest.dontMock('../services/businessService');
        jest.dontMock('../services/marketplace/businessStoryStateService');
    });

    test('GET /api/marketplace/business/:bizId selects and publishes both switches on data.business', () => {
        const src = fs.readFileSync(path.join(__dirname, '../controllers/hotelMarketplaceController.js'), 'utf-8');
        expect(src).toMatch(/selfServiceDineIn: true,\s+acceptsReservations: true,/);
        expect(src).toContain('...withPublicDineInSwitches(withPublicFeatured(shown)),');
        const { withPublicDineInSwitches } = require('../services/marketplace/dineInSwitches');
        expect(withPublicDineInSwitches({ a: 1, selfServiceDineIn: 'true' })).toEqual({ a: 1, selfServiceDineIn: false, acceptsReservations: false });
    });
});
