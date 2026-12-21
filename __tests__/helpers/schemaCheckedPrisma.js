// __tests__/helpers/schemaCheckedPrisma.js
// =============================================================================
// A stub Prisma client that refuses what the real one refuses.
//
// A plain stub accepts any model, field or enum value, so a query written
// against a guessed schema passes its tests and fails on the database (the
// routes fixed beside this helper asked for prisma.escrow, PayrollRecord
// .netPayUsdc, status 'PENDING' on BusinessOrder, User.full_name ...).
// This checks every call's arguments against the generated client's own
// schema (Prisma.dmmf): unknown models, unknown fields in where / select /
// include / omit / orderBy / data / by, relation filters on scalar fields,
// and enum values the enum does not have all throw, as Prisma does. The
// answers come from handlers the test supplies.
//
//   const db = schemaCheckedPrisma({
//       payrollRecord: { findMany: async (args) => rows },
//   });
//
// A model or method with no handler answers [] (findMany), null (findFirst,
// findUnique), 0 (count), { count: 0 } (updateMany, deleteMany) or the data
// written (create, update), after the same check. It is not a query engine:
// it checks the shape of the question, the test decides the answer.
// =============================================================================

const { Prisma } = require('@prisma/client');

const MODELS = new Map(Prisma.dmmf.datamodel.models.map((m) => [m.name, m]));
const ENUMS = new Map(Prisma.dmmf.datamodel.enums.map((e) => [e.name, new Set(e.values.map((v) => v.name))]));
const delegateToModel = new Map([...MODELS.keys()].map((name) => [name.charAt(0).toLowerCase() + name.slice(1), name]));

const SCALAR_FILTERS = new Set(['equals', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'not', 'contains', 'startsWith', 'endsWith', 'mode', 'has', 'hasEvery', 'hasSome', 'isEmpty', 'path', 'string_contains', 'array_contains']);
const LIST_RELATION_FILTERS = new Set(['some', 'every', 'none']);
const ONE_RELATION_FILTERS = new Set(['is', 'isNot']);
const NESTED_WRITES = new Set(['create', 'createMany', 'connect', 'connectOrCreate', 'disconnect', 'set', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const SCALAR_UPDATES = new Set(['set', 'increment', 'decrement', 'multiply', 'divide', 'push']);

const refuse = (message) => { throw Object.assign(new Error(message), { name: 'PrismaClientValidationError' }); };

function fieldOf(model, name, where) {
    const field = model.fields.find((f) => f.name === name);
    if (!field) refuse(`Unknown argument \`${name}\` on ${model.name} (${where}).`);
    return field;
}

function checkEnumValue(field, value, where) {
    if (field.kind !== 'enum' || value === null || value === undefined) return;
    const allowed = ENUMS.get(field.type);
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
        if (typeof v === 'string' && !allowed.has(v)) {
            refuse(`Invalid value for argument \`${field.name}\` (${where}). Expected ${field.type}. Got ${v}.`);
        }
    }
}

function checkScalarFilter(field, value, where) {
    if (value === null || typeof value !== 'object' || value instanceof Date || Array.isArray(value) || Prisma.Decimal.isDecimal(value)) {
        if (field.isList && Array.isArray(value)) return;
        checkEnumValue(field, value, where);
        return;
    }
    for (const [op, v] of Object.entries(value)) {
        if (!SCALAR_FILTERS.has(op)) refuse(`Unknown filter \`${op}\` on ${field.name} (${where}).`);
        if (op === 'not' && v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) checkScalarFilter(field, v, where);
        else if (op !== 'mode' && op !== 'path') checkEnumValue(field, v, where);
    }
}

function checkWhere(model, where, at = 'where') {
    if (where === undefined || where === null) return;
    for (const [key, value] of Object.entries(where)) {
        if (value === undefined) continue;
        if (key === 'AND' || key === 'OR' || key === 'NOT') {
            (Array.isArray(value) ? value : [value]).forEach((w) => checkWhere(model, w, `${at}.${key}`));
            continue;
        }
        // Compound unique inputs (a_b: { a, b }) are checked field by field.
        if (!model.fields.some((f) => f.name === key) && key.includes('_') && value && typeof value === 'object') {
            Object.keys(value).forEach((k) => fieldOf(model, k, `${at}.${key}`));
            continue;
        }
        const field = fieldOf(model, key, at);
        if (field.kind === 'object') {
            const related = MODELS.get(field.type);
            if (value === null) continue;
            const ops = Object.keys(value);
            const filters = field.isList ? LIST_RELATION_FILTERS : ONE_RELATION_FILTERS;
            if (ops.length && ops.every((op) => filters.has(op))) ops.forEach((op) => checkWhere(related, value[op], `${at}.${key}.${op}`));
            else if (field.isList) refuse(`A list relation \`${key}\` needs some/every/none (${at}).`);
            else checkWhere(related, value, `${at}.${key}`);
        } else {
            checkScalarFilter(field, value, `${at}.${key}`);
        }
    }
}

function checkSelection(model, args, at) {
    if (!args || args === true) return;
    if (args.select && args.include) refuse(`Use select or include, not both (${at}).`);
    if (args.select && args.omit) refuse(`Use select or omit, not both (${at}).`);
    for (const [key, value] of Object.entries(args.select || {})) {
        if (key === '_count') continue;
        const field = fieldOf(model, key, `${at}.select`);
        if (field.kind === 'object') checkNested(MODELS.get(field.type), value, `${at}.select.${key}`);
        else if (value !== true && value !== false) refuse(`Scalar \`${key}\` cannot take nested arguments (${at}).`);
    }
    for (const [key, value] of Object.entries(args.include || {})) {
        if (key === '_count') continue;
        const field = fieldOf(model, key, `${at}.include`);
        if (field.kind !== 'object') refuse(`\`${key}\` is not a relation and cannot be included (${at}).`);
        checkNested(MODELS.get(field.type), value, `${at}.include.${key}`);
    }
    for (const key of Object.keys(args.omit || {})) {
        const field = fieldOf(model, key, `${at}.omit`);
        if (field.kind === 'object') refuse(`Relation \`${key}\` cannot be omitted (${at}).`);
    }
}

function checkNested(model, value, at) {
    if (value === true || value === false) return;
    checkSelection(model, value, at);
    if (value.where) checkWhere(model, value.where, `${at}.where`);
    if (value.orderBy) checkOrderBy(model, value.orderBy, `${at}.orderBy`);
}

function checkOrderBy(model, orderBy, at) {
    (Array.isArray(orderBy) ? orderBy : [orderBy]).forEach((o) => Object.keys(o).forEach((k) => fieldOf(model, k, at)));
}

function checkData(model, data, at) {
    (Array.isArray(data) ? data : [data]).forEach((row) => {
        for (const [key, value] of Object.entries(row || {})) {
            if (value === undefined) continue;
            const field = fieldOf(model, key, at);
            if (field.kind === 'object') {
                const related = MODELS.get(field.type);
                for (const [op, nested] of Object.entries(value)) {
                    if (!NESTED_WRITES.has(op)) refuse(`Unknown nested write \`${op}\` on ${key} (${at}).`);
                    if (op === 'create') checkData(related, nested, `${at}.${key}.create`);
                    if (op === 'createMany') checkData(related, nested.data, `${at}.${key}.createMany`);
                }
            } else if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !Prisma.Decimal.isDecimal(value) && field.type !== 'Json') {
                Object.keys(value).forEach((op) => { if (!SCALAR_UPDATES.has(op)) refuse(`Unknown update \`${op}\` on ${key} (${at}).`); });
            } else {
                checkEnumValue(field, value, `${at}.${key}`);
            }
        }
    });
}

function checkArgs(model, method, args = {}) {
    const at = `${model.name}.${method}`;
    if (args.where) checkWhere(model, args.where, `${at}.where`);
    checkSelection(model, args, at);
    if (args.orderBy) checkOrderBy(model, args.orderBy, `${at}.orderBy`);
    if (args.data) checkData(model, args.data, `${at}.data`);
    if (args.create) checkData(model, args.create, `${at}.create`);
    if (args.update) checkData(model, args.update, `${at}.update`);
    if (args.by) args.by.forEach((k) => fieldOf(model, k, `${at}.by`));
    for (const agg of ['_sum', '_avg', '_min', '_max']) {
        if (args[agg]) Object.keys(args[agg]).forEach((k) => fieldOf(model, k, `${at}.${agg}`));
    }
}

const DEFAULTS = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    findFirstOrThrow: async () => { throw new Error('No record found'); },
    count: async () => 0,
    aggregate: async () => ({ _sum: {}, _count: {} }),
    groupBy: async () => [],
    create: async (args) => ({ ...(args.data || {}) }),
    update: async (args) => ({ ...(args.data || {}) }),
    upsert: async (args) => ({ ...(args.create || {}) }),
    updateMany: async () => ({ count: 0 }),
    deleteMany: async () => ({ count: 0 }),
    delete: async () => ({}),
    createMany: async () => ({ count: 0 }),
};

// Properties that test tooling (jest matchers, util.inspect, promise checks)
// reads from any object; they are not model accesses.
const NOT_MODELS = new Set(['then', 'asymmetricMatch', 'toJSON', 'inspect', 'nodeType', 'tagName', 'constructor', 'length', 'prototype', '_isMockFunction', 'mock']);

function schemaCheckedPrisma(handlers = {}, extra = {}) {
    const calls = [];
    const client = new Proxy({ calls, ...extra }, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (prop === '$transaction') {
                return async (arg) => (typeof arg === 'function' ? arg(client) : Promise.all(arg));
            }
            if (typeof prop !== 'string' || prop.startsWith('$') || NOT_MODELS.has(prop) || prop.startsWith('@@')) return undefined;
            const modelName = delegateToModel.get(prop);
            if (!modelName) {
                // Fail the call, not the property read, so a query built
                // beside other queries (Promise.all) rejects like they do.
                const message = `prisma.${prop} is not a model in the schema.`;
                return new Proxy({}, { get: () => async () => refuse(message) });
            }
            const model = MODELS.get(modelName);
            const own = handlers[prop] || {};
            const delegate = new Proxy({}, {
                get(_t, method) {
                    if (typeof method !== 'string') return undefined;
                    const impl = own[method] || DEFAULTS[method];
                    if (!impl) refuse(`prisma.${prop}.${method} is not handled by this stub.`);
                    return async (args = {}) => {
                        checkArgs(model, method, args);
                        calls.push({ model: prop, method, args });
                        return impl(args);
                    };
                },
            });
            target[prop] = delegate;
            return delegate;
        },
    });
    return client;
}

module.exports = { schemaCheckedPrisma, checkArgs: (modelName, method, args) => checkArgs(MODELS.get(modelName), method, args) };
