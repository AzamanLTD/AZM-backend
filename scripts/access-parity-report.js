#!/usr/bin/env node
// scripts/access-parity-report.js
// =============================================================================
// READ-ONLY old-versus-new rights comparison (13 Dec 2026).
//
// For every employee that is not terminated, compares
//   OLD: what middleware/requirePermission.resolvePermissions answers today
//        (the stored BusinessEmployee.permissions[], normalised), with
//   NEW: what the access model computes (services/access/effectiveRights),
//        before implied keys are added.
// and prints every difference. A business is safe to switch to the new model
// only when this prints no MISMATCH.
//
// It only READS: findMany / findUnique through Prisma, no writes, no DDL, no
// transactions, no migrations, nothing is created. It is a DRY RUN by nature.
// It is not run by CI, by `npm run release` or at boot.
//
// It never uses DATABASE_URL by accident: point it at a database on purpose.
//
//   ACCESS_PARITY_DATABASE_URL=postgresql://... node scripts/access-parity-report.js
//   node scripts/access-parity-report.js --url postgresql://...   [--batch 500]
//        [--business <id>] [--json report.json] [--limit 100000]
//
// Exit code: 0 no mismatch, 1 at least one mismatch, 2 could not run.
// =============================================================================
'use strict';

const fs = require('fs');
const { normalizePermissions } = require('../config/permissionTemplates');
const { isKnownKey } = require('../config/accessCatalog');

const sorted = (list) => [...new Set(list)].sort();

/**
 * One person. `oldKeys` as resolvePermissions answered, `rights` from
 * employeeRights(). Result status:
 *   MATCH            the same keys;
 *   OUTLET_LIMITED   the new model limits this person to some outlets (expected
 *                    difference: the old model has no outlets), keys listed;
 *   MISMATCH         the new model holds a different set (listed).
 */
function compareEmployee(oldKeys, rights) {
    const oldSet = sorted(oldKeys);
    const newSet = sorted(rights.base.business);
    const outletKeys = sorted(Object.values(rights.base.outlets).flat());
    const missing = oldSet.filter((k) => !newSet.includes(k));
    const extra = newSet.filter((k) => !oldSet.includes(k));
    if (rights.outletIds !== null) {
        return { status: 'OUTLET_LIMITED', missing, extra, outletKeys, source: rights.source };
    }
    if (oldSet.includes('*') || newSet.includes('*')) {
        const same = oldSet.includes('*') && newSet.includes('*');
        return { status: same ? 'MATCH' : 'MISMATCH', missing: same ? [] : oldSet, extra: same ? [] : newSet, outletKeys, source: rights.source };
    }
    return { status: missing.length || extra.length ? 'MISMATCH' : 'MATCH', missing, extra, outletKeys, source: rights.source };
}

const isMissingTable = (err) => err && (err.code === 'P2021' || err.code === 'P2022' || /does not exist/i.test(String(err.message || '')));

/** Walk every non-terminated employee in batches and compare. Reads only. */
async function runParity(prisma, { batch = 500, businessId = null, limit = Infinity, now = new Date() } = {}) {
    const { resolvePermissions } = require('../middleware/requirePermission');
    const { employeeRights } = require('../services/access/effectiveRights');

    const summary = { employees: 0, MATCH: 0, MISMATCH: 0, OUTLET_LIMITED: 0, unknownKeyEmployees: 0, assignmentTables: 'present' };
    const rows = [];
    let cursor = null;
    let withAssignments = true;

    while (summary.employees < limit) {
        const query = {
            where: { status: { not: 'TERMINATED' }, ...(businessId ? { businessProfileId: businessId } : {}) },
            orderBy: { id: 'asc' },
            take: batch,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            select: {
                id: true, userId: true, businessProfileId: true, role: true, status: true, permissions: true,
                ...(withAssignments ? { roleAssignments: { include: { role: true } } } : {}),
            },
        };
        let page;
        try {
            page = await prisma.businessEmployee.findMany(query);
        } catch (err) {
            if (withAssignments && isMissingTable(err)) {
                // Migration not applied yet: compare the stored sets only.
                withAssignments = false;
                summary.assignmentTables = 'absent (migration not applied; stored sets only)';
                continue;
            }
            throw err;
        }
        if (!page.length) break;
        for (const emp of page) {
            if (summary.employees >= limit) break;
            const oldKeys = await resolvePermissions(prisma, emp.userId, emp.businessProfileId);
            const rights = employeeRights({ ...emp, roleAssignments: emp.roleAssignments || [] }, now);
            const result = compareEmployee(oldKeys, rights);
            const unknown = normalizePermissions(emp.permissions).filter((k) => k !== '*' && !isKnownKey(k));
            summary.employees += 1;
            summary[result.status] += 1;
            if (unknown.length) summary.unknownKeyEmployees += 1;
            if (result.status !== 'MATCH' || unknown.length) {
                rows.push({ employeeId: emp.id, businessProfileId: emp.businessProfileId, userId: emp.userId, role: emp.role, status: emp.status, ...result, unknownKeys: unknown });
            }
        }
        cursor = page[page.length - 1].id;
        if (page.length < batch) break;
    }
    return { summary, rows };
}

function parseArgs(argv, env) {
    const out = { url: env.ACCESS_PARITY_DATABASE_URL || null, batch: 500, businessId: null, json: null, limit: Infinity };
    for (let i = 0; i < argv.length; i += 1) {
        const a = argv[i];
        if (a === '--url') out.url = argv[++i];
        else if (a === '--batch') out.batch = Math.max(1, Number(argv[++i]) || 500);
        else if (a === '--business') out.businessId = argv[++i];
        else if (a === '--json') out.json = argv[++i];
        else if (a === '--limit') out.limit = Math.max(1, Number(argv[++i]) || Infinity);
        else throw new Error(`Unknown argument: ${a}`);
    }
    return out;
}

async function main() {
    let args;
    try { args = parseArgs(process.argv.slice(2), process.env); } catch (err) { console.error(err.message); return 2; }
    if (!args.url) {
        console.error('Say which database to read: ACCESS_PARITY_DATABASE_URL=... or --url ... (DATABASE_URL is deliberately not used).');
        return 2;
    }
    const { PrismaClient } = require('@prisma/client');
    const prisma = new PrismaClient({ datasourceUrl: args.url, log: ['error'] });
    try {
        const { summary, rows } = await runParity(prisma, args);
        console.log('Access parity (read-only):');
        console.log(JSON.stringify(summary, null, 2));
        for (const r of rows) {
            console.log(`${r.status}\temployee=${r.employeeId}\tbusiness=${r.businessProfileId}\trole=${r.role}\tmissing=[${r.missing.join(',')}]\textra=[${r.extra.join(',')}]\tunknown=[${r.unknownKeys.join(',')}]`);
        }
        if (args.json) fs.writeFileSync(args.json, JSON.stringify({ summary, rows }, null, 2));
        return summary.MISMATCH > 0 ? 1 : 0;
    } catch (err) {
        console.error('Could not complete the comparison:', err && err.message);
        return 2;
    } finally {
        await prisma.$disconnect().catch(() => {});
    }
}

if (require.main === module) {
    main().then((code) => process.exit(code));
}

module.exports = { compareEmployee, runParity, parseArgs };
