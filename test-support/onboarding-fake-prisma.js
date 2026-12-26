'use strict';
// An in-memory stand-in for the parts of Prisma the onboarding code uses. It
// knows case-insensitive equality, the HandleHold unique indexes (P2002), and it
// records every write so a test can check the written columns against
// prisma/schema.prisma (stub tests alone pass over columns that do not exist).
const fs = require('fs');
const path = require('path');

const SCHEMA = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');

// Field names of one model in schema.prisma.
function schemaFields(model) {
    const m = new RegExp(`\\nmodel ${model} \\{([\\s\\S]*?)\\n\\}`).exec(SCHEMA.replace(/\r\n/g, '\n'));
    if (!m) throw new Error(`model ${model} not in schema.prisma`);
    const names = new Set();
    for (const line of m[1].split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('//') || t.startsWith('@@')) continue;
        names.add(t.split(/\s+/)[0]);
    }
    return names;
}

const eq = (a, b) => (a && typeof a === 'object' && a.equals !== undefined)
    ? (a.mode === 'insensitive' ? String(b).toLowerCase() === String(a.equals).toLowerCase() : b === a.equals)
    : b === a;

function matches(row, where = {}) {
    return Object.entries(where).every(([k, cond]) => {
        if (k === 'OR') return cond.some((w) => matches(row, w));
        if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            if ('equals' in cond) return eq(cond, row[k]);
            if ('gt' in cond) return row[k] > cond.gt;
            if ('lte' in cond) return row[k] <= cond.lte;
            if ('in' in cond) return cond.in.includes(row[k]);
            if ('not' in cond) return row[k] !== cond.not;
        }
        return row[k] === cond;
    });
}

function makeFakePrisma({ users = [], settings = null, pastNames = [] } = {}) {
    const writes = [];
    const db = { users: users.map((u, i) => ({ id: u.id ?? i + 1, referredByCode: null, referredByUserId: null, ...u })), holds: [] };
    let nextId = 1000;
    const pick = (row, select) => {
        if (!row) return row;
        if (!select) return { ...row };
        return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
    };
    const rec = (model, op, data) => writes.push({ model, op, data });

    const prisma = {
        _db: db,
        _writes: writes,
        user: {
            findFirst: async ({ where, select }) => pick(db.users.find((u) => matches(u, where)), select) || null,
            findMany: async ({ where, select }) => db.users.filter((u) => matches(u, where)).map((u) => pick(u, select)),
            findUnique: async ({ where, select }) => pick(db.users.find((u) => Object.entries(where).every(([k, v]) => u[k] === v)), select) || null,
            create: async ({ data }) => { rec('User', 'create', data); const row = { id: nextId += 1, ...data }; db.users.push(row); return { ...row }; },
            update: async ({ where, data, select }) => {
                rec('User', 'update', data);
                const row = db.users.find((u) => u.id === where.id);
                Object.assign(row, data);
                return pick(row, select);
            },
            updateMany: async ({ where, data }) => {
                rec('User', 'updateMany', data);
                const rows = db.users.filter((u) => matches(u, where));
                rows.forEach((r) => Object.assign(r, data));
                return { count: rows.length };
            },
        },
        handleHold: {
            findFirst: async ({ where, select }) => pick(db.holds.find((h) => matches(h, where)), select) || null,
            findMany: async ({ where, select }) => db.holds.filter((h) => matches(h, where)).map((h) => pick(h, select)),
            deleteMany: async ({ where }) => {
                const keep = db.holds.filter((h) => !matches(h, where));
                const count = db.holds.length - keep.length;
                db.holds = keep;
                return { count };
            },
            create: async ({ data, select }) => {
                rec('HandleHold', 'create', data);
                if (db.holds.some((h) => h.handleKey === data.handleKey || h.deviceId === data.deviceId)) {
                    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
                }
                const row = { createdAt: new Date(0), ...data };
                db.holds.push(row);
                return pick(row, select);
            },
        },
        // Usernames somebody left lately.
        pastUsername: {
            findUnique: async ({ where }) => pastNames.find((n) => n.nameKey === where.nameKey) || null,
            findMany: async ({ where }) => pastNames.filter((n) => matches(n, where)),
        },
        globalSettings: {
            findUnique: async () => (settings ? { ...settings } : null),
        },
    };
    return prisma;
}

// Every key written to `model` across the recorded writes, as a sorted list.
function writtenKeys(prisma, model) {
    return [...new Set(prisma._writes.filter((w) => w.model === model).flatMap((w) => Object.keys(w.data)))].sort();
}

module.exports = { makeFakePrisma, schemaFields, writtenKeys };
