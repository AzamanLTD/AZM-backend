// The release step that applies the app migrations, and the rule that keeps
// production from missing one again. No database: the client is a stand-in.
'use strict';

const fs = require('fs');
const path = require('path');
const { installAppSchemaOverlay, migrationSql, APP_MIGRATIONS } = require('../infra/install-app-schema-overlay');

const ROOT = path.join(__dirname, '..');
const MIGRATIONS = path.join(ROOT, 'prisma', 'migrations');

/** A client that knows which [table, column] exist and what each file creates. */
function fakeClient(existing = [], { failOn } = {}) {
    const there = new Set(existing.map(([t, c]) => `${t}.${c || ''}`));
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            if (/information_schema/.test(sql)) {
                return { rows: there.has(`${params[0]}.${params[1] || ''}`) ? [{}] : [] };
            }
            calls.push(sql);
            const migration = APP_MIGRATIONS.find((m) => migrationSql(m.name) === sql);
            if (migration) {
                if (migration.name === failOn) throw new Error('lock timeout');
                there.add(`${migration.created[0]}.${migration.created[1] || ''}`);
            }
            return { rows: [] };
        },
    };
}

test('every listed migration exists, in date order, and creates what it names', () => {
    const names = APP_MIGRATIONS.map((m) => m.name);
    expect(names).toEqual([...names].sort());
    for (const { name, created: [table, column] } of APP_MIGRATIONS) {
        expect(migrationSql(name)).toMatch(new RegExp(column
            ? `"${column}"` : `CREATE TABLE (IF NOT EXISTS )?"${table}"`));
    }
});

test('the listed migrations remove and rewrite nothing', () => {
    for (const { name } of APP_MIGRATIONS) {
        const sql = migrationSql(name).split('\n').map((line) => line.replace(/--.*$/, '')).join('\n');
        expect(sql).not.toMatch(/\bDROP (TABLE|COLUMN|TYPE)\b|\bDELETE FROM\b|\bTRUNCATE\b|^\s*UPDATE\s+"/im);
        // Transactions belong to the installer.
        expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    }
});

test('each missing migration runs in its own transaction; a second run does nothing', async () => {
    const client = fakeClient();
    const first = await installAppSchemaOverlay(client);
    expect(first.applied).toEqual(APP_MIGRATIONS.map((m) => m.name));
    expect(client.calls.filter((c) => c === 'BEGIN')).toHaveLength(APP_MIGRATIONS.length);
    expect(client.calls.filter((c) => c === 'COMMIT')).toHaveLength(APP_MIGRATIONS.length);

    client.calls.length = 0;
    expect(await installAppSchemaOverlay(client)).toEqual({ applied: [], alreadyThere: APP_MIGRATIONS.length });
    expect(client.calls).toEqual([]);
});

test('a failure rolls that migration back, names it and stops', async () => {
    const failOn = '20261220234000_shop_receipts';
    const client = fakeClient([], { failOn });
    await expect(installAppSchemaOverlay(client)).rejects.toThrow(`${failOn}: lock timeout`);
    expect(client.calls[client.calls.length - 1]).toBe('ROLLBACK');
});

test('no migration can be left out of the release', () => {
    const infra = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) walk(file);
        else if (/\.(js|sql)$/.test(e.name)) infra.push(fs.readFileSync(file, 'utf8'));
    });
    walk(path.join(ROOT, 'infra'));
    // Several installers apply a file from prisma/sql; count the ones they name.
    const sqlDir = path.join(ROOT, 'prisma', 'sql');
    const named = infra.join('\n');
    const applied = fs.readdirSync(sqlDir).filter((f) => named.includes(f))
        .map((f) => fs.readFileSync(path.join(sqlDir, f), 'utf8'));
    const installers = [named, ...applied].join('\n');
    const listed = new Set(APP_MIGRATIONS.map((m) => m.name));

    const missing = [];
    for (const name of fs.readdirSync(MIGRATIONS).filter((n) => n >= '20261206' && /^\d/.test(n) && !listed.has(n))) {
        const sql = fs.readFileSync(path.join(MIGRATIONS, name, 'migration.sql'), 'utf8').replace(/--.*$/gm, '');
        const created = [
            ...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?"(\w+)"/g),
            ...sql.matchAll(/ADD COLUMN\s+(?:IF NOT EXISTS )?"(\w+)"/g),
        ].map((m) => m[1]);
        for (const object of new Set(created)) {
            if (!new RegExp(`\\b${object}\\b`).test(installers)) missing.push(`${name}: ${object}`);
        }
    }
    // Add the migration to APP_MIGRATIONS, or give it an installer.
    expect(missing).toEqual([]);
});
