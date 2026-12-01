// =============================================================================
// An owner of several businesses stays on the same one.
//
// BusinessProfile.userId is not unique: a user may own several businesses.
// "The caller's business" was found with findFirst({ where: { userId } }) and
// no order, in requirePermission (resolveBusinessContext), businessActor, the
// finance / inventory / POS / tax-preset routers, payroll, the ban guard, the
// KYB gates and a dozen controllers and services. PostgreSQL then answers
// with whichever of the owner's rows it reads first, and an UPDATE writes a
// new version of the row, which can move it behind the others: pausing the
// business, saving its look or its overbooking setting, editing its profile,
// and the next request acted for a different business.
//
// Every lookup now goes through services/ownedBusiness (oldest by createdAt,
// then id). The stand-in below keeps the owner's rows in the order
// PostgreSQL would read them (a written row moves to the end) and honours
// orderBy, so an unordered lookup changes its answer after a write exactly as
// the database does. No way to choose another business is added here.
// =============================================================================

jest.mock('../src/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { findOwnedBusiness } = require('../services/ownedBusiness');
const { resolveBusinessContext, requirePermission } = require('../middleware/requirePermission');
const { resolveBusinessActor } = require('../services/businessActor');
const { establishBusinessRequestContext } = require('../middleware/banGuardMiddleware');
const { getBusinessRequestContext } = require('../src/lib/businessRequestContext');
const { runWithRequestContext } = require('../utils/requestContext');
const { PayrollService } = require('../services/businessOS/payrollService');
const businessService = require('../services/businessService');
const transitController = require('../controllers/transitController');
const { kybGate } = require('../middleware/kybGateMiddleware');
const legacyKybGate = require('../middleware/kybGate');
const bizNotificationController = require('../controllers/bizNotificationController');
const webhookController = require('../controllers/webhookController');
const businessKybController = require('../controllers/businessKybController');
const marketplaceFinanceController = require('../controllers/marketplaceFinanceController');
const followController = require('../controllers/followController');
const businessAdService = require('../services/businessAdService');

const OWNER = 900;
const A = 'biz-a-oldest';
const B = 'biz-b';
const C = 'biz-c';

function world() {
    // In the order PostgreSQL would read them. A is the oldest: the one every
    // lookup must answer. It is the only one verified and not suspended, and
    // the only one that turned off boarding by ID check.
    const rows = [
        { id: A, userId: OWNER, createdAt: new Date('2026-01-01T00:00:00Z'), businessName: 'Oldest', category: 'RETAIL', kybStatus: 'VERIFIED', isSuspended: false, businessMeta: { transitBoarding: { allowIdCheck: false } } },
        { id: B, userId: OWNER, createdAt: new Date('2026-02-01T00:00:00Z'), businessName: 'Second', category: 'RETAIL', kybStatus: 'PENDING', isSuspended: true, businessMeta: {} },
        { id: C, userId: OWNER, createdAt: new Date('2026-03-01T00:00:00Z'), businessName: 'Third', category: 'RETAIL', kybStatus: 'PENDING', isSuspended: true, businessMeta: {} },
    ];
    const written = [];
    const seen = new Set();

    const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v);
    const sorted = (list, orderBy) => [...list].sort((x, y) => {
        for (const o of [].concat(orderBy)) {
            const [[k, dir]] = Object.entries(o);
            const c = x[k] < y[k] ? -1 : x[k] > y[k] ? 1 : 0;
            if (c) return dir === 'desc' ? -c : c;
        }
        return 0;
    });
    const project = (row, args = {}) => {
        if (!row) return null;
        if (!args.select) return { ...row };
        return Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, row[k]]));
    };

    const businessProfile = {
        findFirst: jest.fn(async (args = {}) => {
            let list = rows.filter((r) => matches(r, args.where));
            if (args.orderBy) list = sorted(list, args.orderBy);
            return project(list[0], args);
        }),
        findUnique: jest.fn(async (args = {}) => project(rows.find((r) => matches(r, args.where)), args)),
        // An UPDATE writes a new version of the row: it is read last from now on.
        update: jest.fn(async ({ where, data, select }) => {
            const i = rows.findIndex((r) => matches(r, where));
            const next = { ...rows[i], ...data, updatedAt: new Date() };
            rows.splice(i, 1);
            rows.push(next);
            written.push(next.id);
            return project(next, { select });
        }),
    };

    // Every other table: empty, and remember which business it was asked about.
    const note = (args) => {
        const where = args && args.where;
        if (where && typeof where.businessProfileId === 'string') seen.add(where.businessProfileId);
        if (where && typeof where.payeeId === 'string') seen.add(where.payeeId);
    };
    const table = (overrides = {}) => new Proxy(overrides, {
        get: (target, method) => {
            if (method in target) return target[method];
            if (typeof method !== 'string') return undefined;
            return async (args) => {
                note(args);
                if (method === 'findMany' || method === 'groupBy') return [];
                if (method === 'count') return 0;
                if (method === 'aggregate') return { _sum: {}, _count: 0 };
                return null;
            };
        },
    });

    const tables = {
        businessProfile,
        user: { findUnique: jest.fn(async () => ({ tokenVersion: 0, banStatus: 'ACTIVE', banUntil: null, isDeleted: false })) },
        businessEmployee: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        // The ad belongs to A: removing it works only when acting for A.
        businessAdPost: table({
            findUnique: async () => ({ id: 'ad-1', businessProfileId: A }),
            delete: async () => ({ id: 'ad-1' }),
        }),
    };
    // The profile edit locks its row with raw SQL: answer it the same way.
    const queryRaw = async (strings, ...values) => {
        const sql = strings.join('?').replace(/\s+/g, ' ');
        if (/WHERE "id" = \?/.test(sql)) return rows.filter((r) => r.id === values[0]).map((r) => ({ id: r.id }));
        if (/WHERE "userId" = \?/.test(sql)) {
            let list = rows.filter((r) => r.userId === values[0]);
            if (/ORDER BY "createdAt" ASC, "id" ASC/.test(sql)) list = sorted(list, [{ createdAt: 'asc' }, { id: 'asc' }]);
            return list.slice(0, 1).map((r) => ({ id: r.id }));
        }
        throw new Error(`unexpected SQL: ${sql}`);
    };
    const prisma = new Proxy(tables, {
        get: (target, key) => {
            if (key in target) return target[key];
            if (key === '$queryRaw') return queryRaw;
            if (key === '$transaction') return async (fn) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn));
            if (typeof key !== 'string' || key === 'then' || key.startsWith('$')) return undefined;
            target[key] = table();
            return target[key];
        },
    });
    return { prisma, rows, written, seen, write: (id) => businessProfile.update({ where: { id }, data: { isPausedByOwner: true } }) };
}

const appOf = (prisma) => ({ get: (k) => (k === 'prisma' ? prisma : undefined) });
const resOf = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
});
const reqOf = (prisma, extra = {}) => ({ user: { id: OWNER }, app: appOf(prisma), prisma, params: {}, query: {}, body: {}, headers: {}, ...extra });
// Which business a controller read from the other tables.
const readFor = (w) => async (run) => {
    w.seen.clear();
    await run();
    return [...w.seen].join(',') || 'none';
};

// Each answers the id of the business it acted for.
const LOOKUPS = {
    'services/ownedBusiness': async (w) => (await findOwnedBusiness(w.prisma, OWNER, { select: { id: true } })).id,
    'resolveBusinessContext (requirePermission)': async (w) => (await resolveBusinessContext(w.prisma, { id: OWNER })).businessProfileId,
    'requirePermission middleware': async (w) => {
        const req = reqOf(w.prisma, { method: 'GET', path: '/payroll' });
        const res = resOf();
        await new Promise((resolve) => { requirePermission('payroll.view')(req, res, resolve).then(resolve); });
        return req.businessProfileId;
    },
    'resolveBusinessActor (services/businessActor)': async (w) => (await resolveBusinessActor(w.prisma, { id: OWNER })).businessProfileId,
    'ban guard business context': async (w) => {
        let context;
        await establishBusinessRequestContext(reqOf(w.prisma, { method: 'POST', baseUrl: '/api/business-os' }), resOf(), () => { context = getBusinessRequestContext(); });
        return context.businessProfileId;
    },
    'payroll caller business': async (w) => runWithRequestContext({ user: { id: OWNER } }, () => new PayrollService(w.prisma)._resolveCallerBusinessProfileId()),
    'businessService.getBusinessProfile by owner': async (w) => (await businessService.getBusinessProfile(w.prisma, { userId: OWNER })).id,
    'businessService.registerBusiness, already registered': async (w) => (await businessService.registerBusiness(w.prisma, { userId: OWNER, businessName: 'Again', category: 'RETAIL' })).businessProfile.id,
    // The policy is read for the business the owner acts for (businessActor).
    'transit boarding policy': async (w) => {
        const res = resOf();
        await transitController.getBoardingPolicy(reqOf(w.prisma, { method: 'GET' }), res);
        return res.body && res.body.policy && res.body.policy.allowIdCheck === false ? A : `not A (${res.statusCode})`;
    },
    'KYB gate': async (w) => {
        const req = reqOf(w.prisma);
        const res = resOf();
        await kybGate(req, res, () => {});
        return req.businessProfile ? req.businessProfile.id : `refused ${res.statusCode}`;
    },
    'KYB gate (marketplace)': async (w) => {
        const req = reqOf(w.prisma);
        const res = resOf();
        await legacyKybGate(req, res, () => {});
        return req.businessProfile ? req.businessProfile.id : `refused ${res.statusCode}`;
    },
    'business notifications': (w) => readFor(w)(() => bizNotificationController.getUnreadCount(reqOf(w.prisma), resOf())),
    'webhook endpoints': (w) => readFor(w)(() => webhookController.listEndpoints(reqOf(w.prisma), resOf())),
    'KYB status': async (w) => {
        const res = resOf();
        await businessKybController.getKybStatus(reqOf(w.prisma), res);
        return res.body.kybStatus === 'VERIFIED' ? A : `not A (${res.body.kybStatus})`;
    },
    'marketplace finance stats': (w) => readFor(w)(() => marketplaceFinanceController.getStats(reqOf(w.prisma), resOf())),
    'followers': (w) => readFor(w)(() => followController.myFollowers(reqOf(w.prisma), resOf())),
    'removing an ad': async (w) => {
        try {
            await businessAdService.removeAdPost(w.prisma, { adPostId: 'ad-1', userId: OWNER });
            return A;
        } catch (err) {
            return `not A (${err.message})`;
        }
    },
};

async function answers(w) {
    const out = {};
    for (const [name, lookup] of Object.entries(LOOKUPS)) out[name] = await lookup(w);
    return out;
}
const allA = Object.fromEntries(Object.keys(LOOKUPS).map((name) => [name, A]));

describe('an owner of three businesses', () => {
    test('the stand-in reads rows as PostgreSQL does: an unordered lookup moves after a write', async () => {
        const w = world();
        const unordered = async () => (await w.prisma.businessProfile.findFirst({ where: { userId: OWNER } })).id;
        expect(await unordered()).toBe(A);
        await w.write(A);
        expect(await unordered()).toBe(B);
    });

    test('every lookup answers the oldest business, before and after a write to each of them', async () => {
        const w = world();
        expect(await answers(w)).toEqual(allA);
        for (const id of [A, B, C]) {
            await w.write(id);
            expect([`after a write to ${id}`, await answers(w)]).toEqual([`after a write to ${id}`, allA]);
        }
    });

    test('saving settings through the portal keeps acting for the same business', async () => {
        const w = world();
        const app = express();
        app.set('prisma', w.prisma);
        app.use(express.json());
        app.use('/api/business-os', require('../routes/businessOSRoutes'));
        const auth = `Bearer ${jwt.sign({ id: OWNER, tokenVersion: 0 }, process.env.JWT_SECRET)}`;
        const send = (url, body) => request(app).patch(url).set('Authorization', auth).send(body);

        expect((await send('/api/business-os/overbooking', { allowed: true })).status).toBe(200);
        expect((await send('/api/business-os/pause', { paused: true })).status).toBe(200);
        expect((await send('/api/business-os/pause', { paused: false })).status).toBe(200);
        expect((await send('/api/business-os/overbooking', { allowed: false })).status).toBe(200);
        expect(w.written).toEqual([A, A, A, A]);
    });

    test('editing the profile edits the same business, after a write to it', async () => {
        const w = world();
        await w.write(A);
        await businessService.updateBusinessProfile(w.prisma, { userId: OWNER, updates: { description: 'Open late' } });
        expect(w.written).toEqual([A, A]);
    });

    test('staff of the owner\'s second business edit that business\'s profile, not the oldest', async () => {
        const w = world();
        const STAFF = 901;
        w.prisma.businessEmployee.findFirst = jest.fn(async () => ({ businessProfileId: B, businessProfile: { id: B } }));
        w.prisma.businessEmployee.findUnique = jest.fn(async () => ({ permissions: ['settings.manage'], status: 'ACTIVE', role: 'MANAGER' }));
        const res = resOf();
        await require('../controllers/businessController').updateBusinessProfile(
            { ...reqOf(w.prisma, { method: 'PATCH', body: { description: 'Open late' } }), user: { id: STAFF } }, res);
        expect(res.statusCode).toBe(200);
        expect(w.written).toEqual([B]);
    });

    test('two businesses made in the same instant: the lower id', async () => {
        const w = world();
        w.rows.splice(0, w.rows.length,
            { id: 'biz-z', userId: OWNER, createdAt: new Date('2026-01-01T00:00:00Z') },
            { id: 'biz-m', userId: OWNER, createdAt: new Date('2026-01-01T00:00:00Z') });
        expect((await findOwnedBusiness(w.prisma, OWNER)).id).toBe('biz-m');
    });

    test('no user, no business (an absent id never matches every row)', async () => {
        const w = world();
        expect(await findOwnedBusiness(w.prisma, undefined)).toBeNull();
        expect(await findOwnedBusiness(w.prisma, null)).toBeNull();
        expect(w.prisma.businessProfile.findFirst).not.toHaveBeenCalled();
    });
});

describe('the code base', () => {
    // Every BusinessProfile.findFirst whose where names the owner (userId) and
    // not the business (id / bizId) is an owner lookup; only the shared
    // helper may make one, so the choice is the same everywhere.
    const ROOT = path.join(__dirname, '..');
    const DIRS = ['controllers', 'middleware', 'routes', 'services', 'src', 'utils', 'workers', 'repositories'];
    const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === 'node_modules' || e.name === '__tests__' ? [] : files(p);
        return e.name.endsWith('.js') ? [p] : [];
    });
    // The text of the call's `where:` value (up to the next comma or brace at
    // its own level).
    const whereAt = (text, start) => {
        const open = text.indexOf('(', start);
        const w = /\bwhere\s*:/g;
        w.lastIndex = open;
        const m = w.exec(text);
        if (!m) return '';
        let depth = 0;
        for (let i = m.index + m[0].length; i < text.length; i += 1) {
            const ch = text[i];
            if ('({['.includes(ch)) depth += 1;
            if (')}]'.includes(ch)) {
                if (depth === 0) return text.slice(m.index, i);
                depth -= 1;
            }
            if (ch === ',' && depth === 0) return text.slice(m.index, i);
        }
        return text.slice(m.index);
    };

    test('finds a business by its owner only through services/ownedBusiness', () => {
        const offenders = [];
        for (const dir of DIRS) {
            const abs = path.join(ROOT, dir);
            if (!fs.existsSync(abs)) continue;
            for (const file of files(abs)) {
                const rel = path.relative(ROOT, file).split(path.sep).join('/');
                if (rel === 'services/ownedBusiness.js') continue;
                const text = fs.readFileSync(file, 'utf8');
                const re = /businessProfile\.findFirst(?:OrThrow)?\s*\(/g;
                let m;
                while ((m = re.exec(text))) {
                    const where = whereAt(text, m.index);
                    if (/\buserId\b/.test(where) && !/\b(id|bizId)\s*:/.test(where)) {
                        offenders.push(`${rel}:${text.slice(0, m.index).split('\n').length}`);
                    }
                }
            }
        }
        expect(offenders).toEqual([]);
    });

    test('raw SQL that picks a business by its owner orders it the same way', () => {
        const offenders = [];
        for (const dir of DIRS) {
            const abs = path.join(ROOT, dir);
            if (!fs.existsSync(abs)) continue;
            for (const file of files(abs)) {
                const text = fs.readFileSync(file, 'utf8');
                const re = /FROM\s+"BusinessProfile"[^`']{0,200}?WHERE\s+"userId"\s*=/g;
                let m;
                while ((m = re.exec(text))) {
                    const rest = text.slice(m.index, m.index + 400);
                    const statement = rest.slice(0, rest.search(/`|'\s*[,)]/) === -1 ? rest.length : rest.search(/`|'\s*[,)]/));
                    if (!/ORDER BY "createdAt" ASC, "id" ASC/.test(statement)) {
                        offenders.push(`${path.relative(ROOT, file).split(path.sep).join('/')}:${text.slice(0, m.index).split('\n').length}`);
                    }
                }
            }
        }
        expect(offenders).toEqual([]);
    });
});
