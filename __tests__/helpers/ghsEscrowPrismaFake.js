// =============================================================================
// An in-memory Prisma for the cedi escrow money-path suites
// (ghs-store-escrow.test.js). Unlike transitPrismaFake it keeps money as exact
// Prisma.Decimal, rolls a failed $transaction back (every table restored), and
// runs transactions one at a time, as row locks on one escrow would. It backs
// the REAL ledgerService (ledgerAccount / ledgerTransaction / journalEntry with
// the aggregate accountBalance reads), so every posting is the real posting.
// =============================================================================
'use strict';

const { Prisma } = require('@prisma/client');

const D = (v) => (v instanceof Prisma.Decimal ? v : new Prisma.Decimal(String(v)));
const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Prisma.Decimal);
const cmp = (a, b) => {
    if (a == null || b == null) return null;
    if (a instanceof Date || b instanceof Date) return +new Date(a) - +new Date(b);
    if (typeof a === 'number' || typeof b === 'number' || a instanceof Prisma.Decimal || b instanceof Prisma.Decimal) return D(a).comparedTo(D(b));
    return a < b ? -1 : a > b ? 1 : 0;
};
const eq = (a, b) => {
    if (a == null || b == null) return a == null && b == null;
    if (a instanceof Prisma.Decimal || b instanceof Prisma.Decimal) return D(a).eq(D(b));
    return a === b;
};

const OPS = {
    equals: (v, x) => eq(v, x),
    in: (v, x) => x.some((y) => eq(v, y)),
    notIn: (v, x) => !x.some((y) => eq(v, y)),
    gte: (v, x) => v != null && cmp(v, x) >= 0,
    gt: (v, x) => v != null && cmp(v, x) > 0,
    lte: (v, x) => v != null && cmp(v, x) <= 0,
    lt: (v, x) => v != null && cmp(v, x) < 0,
    not: (v, x) => (x === null ? v != null : !eq(v, x)),
    startsWith: (v, x) => typeof v === 'string' && v.startsWith(x),
    contains: (v, x) => typeof v === 'string' && v.includes(x),
};

function makeDb(seed = {}) {
    const tables = {};
    const relations = {};
    let seq = 0;

    function matches(name, row, where = {}) {
        return Object.entries(where).every(([k, cond]) => {
            if (k === 'OR') return cond.some((c) => matches(name, row, c));
            if (k === 'AND') return cond.every((c) => matches(name, row, c));
            if (k === 'NOT') return !matches(name, row, cond);
            const rel = relations[name] && relations[name][k];
            if (rel && isPlainObject(cond) && 'is' in cond) {
                const related = rel(row);
                return cond.is === null ? !related : !!related && matches(rel.table, related, cond.is);
            }
            const v = row[k];
            if (cond === null) return v == null;
            if (isPlainObject(cond)) {
                const keys = Object.keys(cond);
                if (keys.every((op) => op in OPS)) return keys.every((op) => OPS[op](v, cond[op]));
                return false;
            }
            return eq(v, cond);
        });
    }

    function applyData(row, data) {
        for (const [k, v] of Object.entries(data)) {
            if (isPlainObject(v) && ('increment' in v || 'decrement' in v)) {
                const cur = D(row[k] == null ? 0 : row[k]);
                row[k] = 'increment' in v ? cur.plus(D(v.increment)) : cur.minus(D(v.decrement));
            } else if (v !== undefined) {
                row[k] = v;
            }
        }
        row.updatedAt = new Date();
        return row;
    }

    function withInclude(name, row, include) {
        if (!row || !include) return row ? { ...row } : row;
        const out = { ...row };
        for (const [k, on] of Object.entries(include)) {
            if (!on) continue;
            const rel = relations[name] && relations[name][k];
            out[k] = rel ? rel(row) || null : null;
        }
        return out;
    }

    function table(name, rows = []) {
        const t = {
            rows,
            findUnique: jest.fn(async ({ where, include } = {}) => withInclude(name, rows.find((r) => matches(name, r, where)), include)),
            findFirst: jest.fn(async ({ where, include } = {}) => withInclude(name, rows.find((r) => matches(name, r, where || {})), include)),
            findMany: jest.fn(async ({ where, take } = {}) => {
                const out = rows.filter((r) => matches(name, r, where || {})).map((r) => ({ ...r }));
                return take ? out.slice(0, take) : out;
            }),
            count: jest.fn(async ({ where } = {}) => rows.filter((r) => matches(name, r, where || {})).length),
            create: jest.fn(async ({ data, include }) => {
                for (const u of uniques[name] || []) {
                    if (data[u] != null && rows.some((r) => r[u] === data[u])) {
                        throw Object.assign(new Error(`Unique constraint failed on ${name}.${u}`), { code: 'P2002', meta: { target: [u] } });
                    }
                }
                const r = { id: data.id || `${name}-${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...(DEFAULTS[name] || {}), ...data };
                rows.push(r);
                return withInclude(name, r, include);
            }),
            update: jest.fn(async ({ where, data }) => {
                const r = rows.find((x) => matches(name, x, where));
                if (!r) throw Object.assign(new Error(`${name} record to update not found`), { code: 'P2025' });
                return { ...applyData(r, data) };
            }),
            updateMany: jest.fn(async ({ where, data }) => {
                const found = rows.filter((r) => matches(name, r, where));
                found.forEach((r) => applyData(r, data));
                return { count: found.length };
            }),
            upsert: jest.fn(async ({ where, create, update }) => {
                const r = rows.find((x) => matches(name, x, where));
                if (r) return { ...applyData(r, update || {}) };
                return t.create({ data: create });
            }),
            aggregate: jest.fn(async ({ where, _sum }) => {
                const found = rows.filter((r) => matches(name, r, where || {}));
                const sum = {};
                for (const f of Object.keys(_sum || {})) {
                    sum[f] = found.length ? found.reduce((acc, r) => acc.plus(D(r[f] || 0)), new Prisma.Decimal(0)) : null;
                }
                return { _sum: sum };
            }),
        };
        tables[name] = t;
        return t;
    }

    // Schema defaults the services rely on (schema.prisma @default).
    const DEFAULTS = {
        smartEscrow: { payerSatisfied: false, payeeSatisfied: false },
        escrowDispute: { status: 'PENDING' },
    };

    const uniques = {
        ledgerTransaction: ['idempotencyKey'],
        ledgerAccount: ['code'],
        transactionHistory: ['txHash'],
        escrowDispute: ['escrowId'],
        smartEscrow: ['ticketId'],
    };

    const NAMES = ['user', 'smartEscrow', 'escrowDispute', 'ticket', 'businessOrder', 'businessProfile', 'businessProduct',
        'globalSettings', 'transactionHistory', 'ledgerAccount', 'ledgerTransaction', 'journalEntry',
        'adminProfitLog', 'systemProfitFees', 'adminMoneySettingRevision', 'reconciliationException', 'financialOperation'];
    for (const n of NAMES) table(n, (seed[n] || []).map((r) => ({ ...r })));

    relations.smartEscrow = {
        dispute: Object.assign((row) => tables.escrowDispute.rows.find((d) => d.escrowId === row.id), { table: 'escrowDispute' }),
        ticket: Object.assign((row) => tables.ticket.rows.find((t) => t.id === row.ticketId), { table: 'ticket' }),
        reservation: Object.assign(() => null, { table: 'reservation' }),
        transitBooking: Object.assign(() => null, { table: 'transitBooking' }),
    };
    relations.businessOrder = {
        escrow: Object.assign((row) => tables.smartEscrow.rows.find((e) => e.id === row.escrowId), { table: 'smartEscrow' }),
        businessProfile: Object.assign((row) => tables.businessProfile.rows.find((b) => b.id === row.businessProfileId), { table: 'businessProfile' }),
    };

    // One transaction at a time; a throw restores every table.
    let chain = Promise.resolve();
    const db = { ...tables };
    db.$executeRaw = jest.fn(async () => 0);
    db.$queryRaw = jest.fn(async () => []);
    db.$queryRawUnsafe = jest.fn(async () => []);
    db.$transaction = jest.fn((fn) => {
        const run = chain.then(async () => {
            const snapshot = Object.fromEntries(Object.entries(tables).map(([n, t]) => [n, t.rows.map((r) => ({ ...r }))]));
            const tx = { ...tables, $executeRaw: db.$executeRaw, $queryRaw: db.$queryRaw, $queryRawUnsafe: db.$queryRawUnsafe };
            try {
                return await fn(tx);
            } catch (err) {
                for (const [n, rows] of Object.entries(snapshot)) tables[n].rows.splice(0, tables[n].rows.length, ...rows);
                throw err;
            }
        });
        chain = run.catch(() => undefined);
        return run;
    });
    return db;
}

module.exports = { makeDb, D };
