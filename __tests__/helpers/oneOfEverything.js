/**
 * One row in every table, all of them one person's and one business's, for
 * tests that try to reach other people's things. Every number is the same
 * number and every text id the same id, so whatever a door asks for by its id
 * is there, and belongs to somebody else. Every text holds a mark of its own;
 * a mark in an answer says which column was read (`columnsIn`).
 *
 * Only for a throwaway database: foreign keys and triggers are off while the
 * rows are written.
 */
const NUMBER = 990001;
const ID = '7b1f0f0a-3c1e-4b52-9d0e-000000990001';
const REFUSING = /deleted|banned|blocked|hidden|revoked|testing|used|consumed|cancel|suspend|locked|frozen|paused|archived|expired/i;
const LATER = /expires|until|ends|due|to$|checkout/i;
// Figures a business or a person keeps to themselves: all of them this one.
const PRIVATE = /cost|margin|salary|wage|balance|earn|profit/i;
const FIGURE = 43.21;
const q = (name) => `"${name.replace(/"/g, '""')}"`;

async function oneOfEverything(db, { wish = [] } = {}) {
    const columns = await db.$queryRawUnsafe(`
        SELECT c.table_name AS t, c.column_name AS n, c.data_type AS k, c.udt_name AS u, c.is_nullable AS e, c.column_default AS d, c.character_maximum_length AS l
        FROM information_schema.columns c JOIN information_schema.tables x ON x.table_name = c.table_name AND x.table_schema = c.table_schema
        WHERE c.table_schema = 'public' AND x.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER' AND c.table_name NOT LIKE '\\_%' ORDER BY 1, c.ordinal_position`);
    const enums = {};
    for (const { t, v } of await db.$queryRawUnsafe('SELECT t.typname AS t, e.enumlabel AS v FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid ORDER BY e.enumsortorder')) (enums[t] ||= []).push(v);
    const tables = new Map();
    for (const c of columns) tables.set(c.t, [...(tables.get(c.t) || []), c]);

    const marks = new Map();
    const failed = [];
    const rows = new Map();
    const valueOf = (c, mark) => {
        const needed = c.e === 'NO';
        const isId = /(^id|Id|ID|_id)$/.test(c.n);
        if (['integer', 'bigint', 'smallint'].includes(c.k)) return isId ? NUMBER : needed && !c.d ? 7 : undefined;
        if (['numeric', 'double precision', 'real'].includes(c.k) && PRIVATE.test(c.n)) return FIGURE;
        if (['numeric', 'double precision', 'real'].includes(c.k)) return (needed && !c.d) || /ghs|cedi|pesewa/i.test(c.n) ? 7 : undefined;
        if (c.k === 'boolean') return needed ? !REFUSING.test(c.n) : undefined;
        if (c.k.startsWith('timestamp') || c.k === 'date') return needed ? new Date(Date.now() + (LATER.test(c.n) ? 864e5 : -36e5)).toISOString() : undefined;
        if (c.k === 'uuid') return ID;
        if (c.k === 'jsonb' || c.k === 'json') return JSON.stringify({ note: mark });
        if (c.k === 'ARRAY') return c.u === '_text' || c.u === '_varchar' ? `{${mark}}` : undefined;
        if (c.k === 'USER-DEFINED' && enums[c.u]) return needed ? wish.find((w) => enums[c.u].includes(w)) || (c.d && /'([^']+)'/.exec(c.d)?.[1]) || enums[c.u][0] : undefined;
        if (c.k === 'text' || c.k.startsWith('character')) {
            if (isId || /^(bizId|azamanId)$/.test(c.n)) return ID.slice(0, c.l || 99);
            if (/currency/i.test(c.n)) return 'GHS';
            if (/^(status|state|type|kind|role|category)$/i.test(c.n)) return needed && c.d ? /'([^']+)'/.exec(c.d)?.[1] : wish[0] || 'ACTIVE';
            return mark.slice(0, c.l || 99);
        }
        if (c.k === 'bytea') return needed ? '\\x00' : undefined;
        return needed ? null : undefined;
    };
    // One row cannot please every rule about amounts and states; the doors are what is tried.
    for (const { t, c } of await db.$queryRawUnsafe("SELECT conrelid::regclass::text AS t, conname AS c FROM pg_constraint WHERE contype = 'c' AND connamespace = 'public'::regnamespace")) await db.$executeRawUnsafe(`ALTER TABLE ${t} DROP CONSTRAINT ${q(c)}`);
    let at = 0;
    await db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
        for (const [name, cols] of tables) {
            at += 1;
            const given = [];
            cols.forEach((c, i) => {
                const mark = `zq${at}x${i}q`;
                const value = valueOf(c, mark);
                if (value === undefined) return;
                if (typeof value === 'string' && value.includes(mark)) marks.set(mark, `${name}.${c.n}`);
                const kind = c.k === 'ARRAY' ? `${c.u.slice(1)}[]` : c.k === 'USER-DEFINED' ? q(c.u) : c.k;
                given.push({ name: q(c.n), sql: value === null ? 'NULL' : `'${String(value).replace(/'/g, "''")}'::${kind}` });
            });
            await tx.$executeRawUnsafe('SAVEPOINT one');
            const insert = `INSERT INTO ${q(name)} (${given.map((g) => g.name).join(', ')}) VALUES (${given.map((g) => g.sql).join(', ')})`;
            try {
                await tx.$executeRawUnsafe(`DELETE FROM ${q(name)}`);
                await tx.$executeRawUnsafe(insert);
                rows.set(name, insert);
                await tx.$executeRawUnsafe('RELEASE SAVEPOINT one');
            } catch (err) {
                await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT one');
                failed.push(`${name}: ${/message: `([^`]+)`|ERROR: ([^\n]+)/.exec(err.message)?.slice(1).find(Boolean) || err.message.split('\n').pop()}`);
            }
        }
    }, { timeout: 120000, maxWait: 20000 });

    const names = [...tables.keys()];
    /** What the person's own rows hold now, to see afterwards what was changed. */
    const all = names.map((name) => `SELECT ${`'${name}'`} AS t, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS h FROM ${q(name)} t${tables.get(name).some((c) => c.n === 'id') ? ` WHERE t.id::text IN ('${NUMBER}', '${ID}')` : ''}`).join(' UNION ALL ');
    const picture = async () => new Map((await db.$queryRawUnsafe(all)).map((r) => [r.t, r.h]));
    /** Puts the one row back the way it was, beside whatever else is there. */
    const putBack = (name) => rows.has(name) && db.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL session_replication_role = replica');
        const key = tables.get(name).find((c) => c.n === 'id');
        if (key) await tx.$executeRawUnsafe(`DELETE FROM ${q(name)} WHERE id::text IN ('${NUMBER}', '${ID}')`);
        else await tx.$executeRawUnsafe(`DELETE FROM ${q(name)}`);
        await tx.$executeRawUnsafe(rows.get(name));
    }).catch(() => {});
    const columnsIn = (text) => [...new Set((text.match(/zq\d+x\d+q/g) || []).map((m) => marks.get(m)).filter(Boolean)), ...(/\b43\.21/.test(text) ? ['A PRIVATE FIGURE'] : [])];
    return { NUMBER, ID, marks, failed, picture, putBack, columnsIn, tables };
}

module.exports = { oneOfEverything, NUMBER, ID };
