// test-support/storeRewardsPrismaStub.js
// =============================================================================
// An in-memory stand-in for the slice of Prisma that store rewards uses, driven
// by prisma/schema.prisma itself so that it cannot hide a schema fault the way
// a hand-written stub does (a stub accepts any column name; a database does
// not). For every model it:
//   - refuses a written or filtered column the model does not have;
//   - refuses a create that leaves out a required column with no default;
//   - applies the schema's defaults (uuid, now, literals);
//   - enforces every @unique and @@unique (P2002, as Prisma does);
//   - understands the operators the feature uses (in, not, gt/gte/lt/lte,
//     increment, decrement, distinct, orderBy, take/skip);
//   - runs a transaction on a snapshot and rolls back when it throws.
// =============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function parseSchema() {
    const text = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8').replace(/\r\n/g, '\n');
    const models = {};
    const modelNames = new Set([...text.matchAll(/^model (\w+) \{/gm)].map((x) => x[1]));
    const re = /^model (\w+) \{\n([\s\S]*?)\n\}/gm;
    let m;
    while ((m = re.exec(text))) {
        const fields = {};
        const uniques = [];
        for (const raw of m[2].split('\n')) {
            const line = raw.trim();
            if (!line || line.startsWith('//') || line.startsWith('///')) continue;
            if (line.startsWith('@@unique') || line.startsWith('@@id')) {
                uniques.push(/\[(.*?)\]/.exec(line)[1].split(',').map((s) => s.trim()));
                continue;
            }
            if (line.startsWith('@@')) continue;
            const f = /^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(line);
            if (!f) continue;
            const [, name, type, list, optional, attrs] = f;
            fields[name] = { type, list: Boolean(list), optional: Boolean(optional), attrs, relation: attrs.includes('@relation') || modelNames.has(type) };
            if (attrs.includes('@unique')) uniques.push([name]);
            if (attrs.includes('@id')) uniques.push([name]);
        }
        models[m[1]] = { fields, uniques };
    }
    return models;
}

const SCHEMA = parseSchema();
const camel = (n) => n[0].toLowerCase() + n.slice(1);

let lastSerial = 1000000;
function defaultOf(field) {
    const d = /@default\((.*?)\)(?:\s|$)/.exec(field.attrs);
    if (!d) return undefined;
    const v = d[1];
    if (v === 'uuid()') return crypto.randomUUID();
    if (v === 'autoincrement()') return ++lastSerial;
    if (v === 'now()') return new Date();
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if (/^"(.*)"$/.test(v)) return v.slice(1, -1);
    if (/^[A-Z][A-Z_]*$/.test(v)) return v; // an enum value
    if (v === '"[]"' || v === '[]') return [];
    if (/^\[.*\]$/.test(v)) { try { return JSON.parse(v); } catch (_e) { return undefined; } }
    if (v === '"{}"' || v === '{}') return {};
    return undefined;
}

const isDate = (v) => v instanceof Date;
const cmp = (a, b) => (isDate(a) ? a.getTime() - b.getTime() : (typeof a === 'string' && typeof b === 'string' ? (a < b ? -1 : a > b ? 1 : 0) : Number(a) - Number(b)));
const same = (a, b) => (isDate(a) && isDate(b) ? a.getTime() === b.getTime() : String(a) === String(b));

function matchValue(actual, cond) {
    if (cond && typeof cond === 'object' && !isDate(cond) && !Array.isArray(cond)) {
        return Object.entries(cond).every(([op, v]) => {
            if (op === 'in') return v.some((x) => actual !== null && actual !== undefined && same(actual, x));
            if (op === 'notIn') return actual !== null && actual !== undefined && !v.some((x) => same(actual, x));
            if (op === 'not') return v === null ? actual !== null && actual !== undefined : !(actual !== null && actual !== undefined && same(actual, v));
            if (op === 'gt') return actual !== null && actual !== undefined && cmp(actual, v) > 0;
            if (op === 'gte') return actual !== null && actual !== undefined && cmp(actual, v) >= 0;
            if (op === 'lt') return actual !== null && actual !== undefined && cmp(actual, v) < 0;
            if (op === 'lte') return actual !== null && actual !== undefined && cmp(actual, v) <= 0;
            if (op === 'mode') return true;
            if (op === 'contains') return typeof actual === 'string' && (cond.mode === 'insensitive' ? actual.toLowerCase().includes(v.toLowerCase()) : actual.includes(v));
            // Prisma's JSON filter: { path: ['key'], equals: value }
            if (op === 'path') return true;
            if (op === 'equals' && Array.isArray(cond.path)) return cond.path.reduce((o, k) => (o === null || o === undefined ? o : o[k]), actual) === v;
            throw new Error(`stub: unsupported operator ${op}`);
        });
    }
    if (cond === null) return actual === null || actual === undefined;
    return actual !== null && actual !== undefined && same(actual, cond);
}

function createStore(seed = {}) {
    let tables = {};
    for (const name of Object.keys(SCHEMA)) tables[camel(name)] = [];
    // Tables the feature reads but does not own may be seeded with plain rows.
    for (const [k, rows] of Object.entries(seed)) tables[k] = rows.map((r) => ({ ...r }));

    const clone = (rows) => rows.map((r) => ({ ...r }));
    const modelOf = (table) => SCHEMA[table[0].toUpperCase() + table.slice(1)];

    function checkColumns(table, keys, what) {
        const model = modelOf(table);
        if (!model) return; // a table the schema parser does not model (seeded foreign rows)
        for (const k of keys) {
            const isRead = what === 'select' || what === 'include';
            if (!model.fields[k] || (model.fields[k].relation && !isRead)) {
                throw new Error(`stub: ${table}.${k} is not a column of the ${table} model (${what})`);
            }
        }
    }
    function checkWhere(table, where) {
        for (const [k, v] of Object.entries(where || {})) {
            if (k === 'AND' || k === 'OR' || k === 'NOT') continue;
            const model = modelOf(table);
            if (model && !model.fields[k]) {
                // compound unique selectors: businessProfileId_weekKey etc.
                const compound = model.uniques.some((u) => u.join('_') === k);
                if (!compound) throw new Error(`stub: ${table}.${k} is not a column of the ${table} model (where)`);
            }
            void v;
        }
    }
    function expandWhere(table, where) {
        const out = {};
        for (const [k, v] of Object.entries(where || {})) {
            const model = modelOf(table);
            if (model && !model.fields[k] && model.uniques.some((u) => u.join('_') === k)) Object.assign(out, v);
            else out[k] = v;
        }
        return out;
    }
    const matches = (table, row, where) => Object.entries(expandWhere(table, where)).every(([k, cond]) => {
        if (k === 'OR') return cond.some((w) => matches(table, row, w));
        if (k === 'AND') return cond.every((w) => matches(table, row, w));
        if (table === 'story' && k === 'businessProfile' && cond) {
            const linked = tables.businessProfile.find((business) => business.id === row.businessProfileId);
            return linked && matches('businessProfile', linked, cond);
        }
        return matchValue(row[k], cond);
    });

    function applyData(table, row, data) {
        for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === 'object' && !isDate(v) && !Array.isArray(v) && 'increment' in v) row[k] = (row[k] || 0) + v.increment;
            else if (v && typeof v === 'object' && !isDate(v) && !Array.isArray(v) && 'decrement' in v) row[k] = (row[k] || 0) - v.decrement;
            else if (v !== undefined) row[k] = v;
        }
    }

    function assertUnique(table, rows, candidate, ignore) {
        const model = modelOf(table);
        if (!model) return;
        for (const cols of model.uniques) {
            const vals = cols.map((c) => candidate[c]);
            if (vals.some((v) => v === null || v === undefined)) continue; // NULLs never collide
            const hit = rows.find((r) => r !== ignore && cols.every((c, i) => r[c] !== null && r[c] !== undefined && same(r[c], vals[i])));
            if (hit) throw Object.assign(new Error(`Unique constraint failed on the fields: (${cols.join(',')})`), { code: 'P2002', meta: { target: cols } });
        }
    }

    function delegate(table) {
        const model = modelOf(table);
        const list = () => tables[table];
        const sortRows = (rows, orderBy) => {
            const ob = [].concat(orderBy || []);
            if (!ob.length) return rows;
            return [...rows].sort((a, b) => {
                for (const o of ob) {
                    const [k, dir] = Object.entries(o)[0];
                    const c = cmp(a[k] ?? 0, b[k] ?? 0);
                    if (c) return dir === 'desc' ? -c : c;
                }
                return 0;
            });
        };
        // Projection, following to-one relations declared with @relation(fields, references).
        const project = (tbl, row, sel, inc) => {
            if (!row) return null;
            if (!sel && !inc) return { ...row }; // a read is a copy, as from a database
            const m = modelOf(tbl);
            const out = sel ? {} : { ...row };
            const pick = { ...(sel || {}), ...(inc || {}) };
            for (const [k, v] of Object.entries(pick)) {
                const f = m && m.fields[k];
                if (f && f.relation) {
                    const join = /@relation\((?:"\w+", )?fields: \[(\w+)\], references: \[(\w+)\]/;
                    let rel = join.exec(f.attrs);
                    // Infer only an unambiguous inverse to-one key. Unknown
                    // relations must still fail instead of returning no data.
                    if (!rel && !f.list) {
                        const target = modelOf(camel(f.type));
                        const inverse = Object.values(target.fields)
                            .filter((field) => field.relation && camel(field.type) === tbl)
                            .map((field) => join.exec(field.attrs))
                            .filter((key) => key && target.uniques.some((u) => u.length === 1 && u[0] === key[1]));
                        if (inverse.length === 1) rel = [null, inverse[0][2], inverse[0][1]];
                    }
                    if (!rel) throw new Error(`stub: ${tbl}.${k} relation shape is not supported`);
                    const related = tables[camel(f.type)].find((r) => r[rel[2]] === row[rel[1]]) || null;
                    const nested = v && typeof v === 'object' ? v : null;
                    out[k] = related ? project(camel(f.type), { ...related }, nested && nested.select, nested && nested.include) : null;
                } else if (sel) {
                    out[k] = row[k];
                }
            }
            return out;
        };
        const select = (row, sel, inc) => project(table, row, sel, inc);
        const find = (args = {}) => {
            checkWhere(table, args.where);
            if (args.select) checkColumns(table, Object.keys(args.select), 'select');
            if (args.include) checkColumns(table, Object.keys(args.include), 'include');
            let rows = list().filter((r) => matches(table, r, args.where));
            rows = sortRows(rows, args.orderBy);
            if (args.distinct) {
                const seen = new Set();
                rows = rows.filter((r) => { const key = args.distinct.map((d) => String(r[d])).join('|'); if (seen.has(key)) return false; seen.add(key); return true; });
            }
            if (args.skip) rows = rows.slice(args.skip);
            if (args.take) rows = rows.slice(0, args.take);
            return rows;
        };
        return {
            findUnique: async (args) => select(find(args)[0], args.select, args.include),
            findFirst: async (args) => select(find(args)[0], args.select, args.include),
            findMany: async (args) => find(args).map((r) => select({ ...r }, args && args.select, args && args.include)),
            count: async (args = {}) => find(args).length,
            create: async ({ data }) => {
                checkColumns(table, Object.keys(data), 'create');
                const row = {};
                for (const [name, f] of Object.entries(model.fields)) {
                    if (f.relation) continue;
                    if (data[name] !== undefined) { row[name] = data[name]; continue; }
                    const d = defaultOf(f);
                    if (d !== undefined) row[name] = d;
                    else if (/@updatedAt/.test(f.attrs)) row[name] = new Date();
                    else if (f.optional) row[name] = null;
                    else throw new Error(`stub: ${table}.${name} is required and has no default (Argument ${name} is missing)`);
                }
                assertUnique(table, list(), row, null);
                list().push(row);
                return { ...row };
            },
            createMany: async ({ data, skipDuplicates }) => {
                let count = 0;
                for (const row of data) {
                    try { await delegate(table).create({ data: row }); count += 1; } catch (err) {
                        if (!skipDuplicates || err.code !== 'P2002') throw err;
                    }
                }
                return { count };
            },
            update: async ({ where, data }) => {
                checkColumns(table, Object.keys(data), 'update');
                const row = find({ where })[0];
                if (!row) throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
                const next = { ...row };
                applyData(table, next, data);
                assertUnique(table, list(), next, row);
                Object.assign(row, next);
                return { ...row };
            },
            updateMany: async ({ where, data }) => {
                checkColumns(table, Object.keys(data), 'updateMany');
                const rows = find({ where });
                for (const row of rows) {
                    // As the database does: a unique index is enforced on every row an updateMany touches.
                    const next = { ...row };
                    applyData(table, next, data);
                    assertUnique(table, list(), next, row);
                    Object.assign(row, next);
                }
                return { count: rows.length };
            },
            deleteMany: async ({ where } = {}) => {
                const rows = find({ where });
                for (const row of rows) list().splice(list().indexOf(row), 1);
                return { count: rows.length };
            },
            // groupBy({ by, where, _count: { _all: true } }): one row per distinct combination of the `by` columns.
            groupBy: async ({ by, where }) => {
                const groups = new Map();
                for (const row of find({ where })) {
                    const key = by.map((c) => String(row[c])).join('|');
                    if (!groups.has(key)) groups.set(key, { ...Object.fromEntries(by.map((c) => [c, row[c]])), _count: { _all: 0 } });
                    groups.get(key)._count._all += 1;
                }
                return [...groups.values()];
            },
            upsert: async ({ where, create, update }) => {
                const row = find({ where })[0];
                if (row) { checkColumns(table, Object.keys(update), 'upsert.update'); applyData(table, row, update); return { ...row }; }
                return delegate(table).create({ data: create });
            },
        };
    }

    const prisma = {};
    for (const table of Object.keys(tables)) prisma[table] = delegate(table);
    // Transactions run one at a time, as a database serialises conflicting
    // writers: the unique index, not luck, decides a race.
    let queue = Promise.resolve();
    const runTransaction = async (fn) => {
        const snapshot = Object.fromEntries(Object.entries(tables).map(([k, rows]) => [k, clone(rows)]));
        const inner = { ...prisma };
        delete inner.$transaction; // as Prisma's transaction client has none
        try {
            return await fn(inner);
        } catch (err) {
            for (const [k, rows] of Object.entries(snapshot)) tables[k].splice(0, tables[k].length, ...rows);
            throw err;
        }
    };
    prisma.$transaction = (fn) => {
        const result = queue.then(() => runTransaction(fn));
        queue = result.catch(() => {});
        return result;
    };
    prisma.tables = tables;
    return prisma;
}

module.exports = { createStore, SCHEMA };
