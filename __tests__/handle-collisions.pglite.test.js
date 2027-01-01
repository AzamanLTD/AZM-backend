'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { KEPT_DAYS } = require('../services/onboarding/pastUsernames');

test('handle preflight returns anonymous counts and never changes a record', () => {
    // The WebAssembly engine runs outside Jest. No database URL, Prisma,
    // installer, migrations, network or real records are needed.
    const run = async () => {
        const { PGlite } = require('@electric-sql/pglite');
        const sql = require('node:fs').readFileSync('infra/check-handle-collisions.sql', 'utf8');
        const db = new PGlite();
        const inspect = async () => {
            await db.exec('BEGIN READ ONLY');
            const { rows } = await db.query(sql);
            await db.exec('ROLLBACK');
            if (rows.length !== 1) throw Error('Expected one aggregate');
            return rows[0];
        };
        try {
            await db.exec(`
                SET TIME ZONE 'Pacific/Honolulu';
                CREATE TABLE "User" (id int PRIMARY KEY, username text UNIQUE, "isDeleted" boolean DEFAULT false);
                CREATE TABLE "PastUsername" ("nameKey" text PRIMARY KEY, "userId" int, name text, "leftAt" timestamp);
                CREATE TABLE "HandleHold" ("handleKey" text PRIMARY KEY, handle text, "expiresAt" timestamp);
                INSERT INTO "User" VALUES (1,'Kojo',false), (2,'Ama_M',false), (3,'Yaw',false);
                INSERT INTO "PastUsername" VALUES
                    ('kojo',1,'KOJO',timezone('UTC',now())),
                    ('yaw',1,'Yaw',timezone('UTC',now()) - interval '180 days'),
                    ('former',2,'Former',timezone('UTC',now()) - interval '179 days');
                INSERT INTO "HandleHold" VALUES ('kojo','Kojo',timezone('UTC',now()) - interval '1 minute');
            `);
            const clean = await inspect();
            await db.exec(`
                INSERT INTO "User" VALUES (4,'AMA_M',true), (5,'Former',false);
                INSERT INTO "HandleHold" VALUES
                    ('ama_m','Ama_M',timezone('UTC',now()) + interval '1 minute'),
                    ('bad_key','unused',timezone('UTC',now()) + interval '1 minute');
            `);
            const conflicts = await inspect();
            const repeated = await inspect();
            await db.exec('CREATE SCHEMA elsewhere; SET search_path TO elsewhere, public;');
            const wrong = await inspect();
            console.log(JSON.stringify({ clean, conflicts, repeated, wrong }));
        } finally {
            await db.close();
        }
    };
    expect(KEPT_DAYS).toBe(180);
    const result = JSON.parse(execFileSync(process.execPath, ['-e', '(' + run.toString() + ')()'], {
        cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 90000,
    }));
    const counts = n => ({
        target_schema: true, duplicate_current_keys: n,
        protected_by_another_owner: n, overlapping_holds: n, inconsistent_stored_keys: n,
    });
    expect(result.clean).toEqual(counts(0));
    expect(result.conflicts).toEqual(counts(1));
    expect(result.repeated).toEqual(result.conflicts);
    expect(result.wrong).toEqual({ ...counts(null), target_schema: false });
}, 120000);
