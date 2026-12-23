// The rights change log: written with the change, never swallowed.
const { diffKeys, writeAccessChange, recordAccessChange, ACCESS_ACTIONS } = require('../services/access/accessAuditService');

function fakeDb({ failOn = null } = {}) {
    const calls = [];
    const step = (name, result) => async (args) => {
        if (failOn === name) throw new Error(`${name} failed`);
        calls.push([name, args]);
        return typeof result === 'function' ? result(args) : result;
    };
    return {
        calls,
        accessChangeLog: { create: step('accessChangeLog.create', (a) => ({ id: 'log-1', ...a.data })) },
        businessProfile: { update: step('businessProfile.update', { id: 'biz-a' }) },
        auditLog: { create: step('auditLog.create', { id: 'audit-1' }) },
    };
}

describe('diffKeys', () => {
    test('added and removed, sorted, from lists or { permissions }', () => {
        expect(diffKeys(['b', 'a'], ['c', 'a'])).toEqual({ added: ['c'], removed: ['b'] });
        expect(diffKeys({ permissions: ['a'] }, { permissions: ['a'] })).toEqual({ added: [], removed: [] });
        expect(diffKeys(undefined, ['x'])).toEqual({ added: ['x'], removed: [] });
    });
});

describe('writeAccessChange', () => {
    const entry = { businessProfileId: 'biz-a', actorId: 1, actorKind: 'OWNER', subjectUserId: 7, subjectEmployeeId: 'e1', action: 'GRANT_ADDED', before: ['a'], after: ['a', 'b'], reason: 'covering the till', ipAddress: '10.0.0.1', requestId: 'req-1' };

    test('writes the log row, bumps the epoch and mirrors to AuditLog, all with the one client', async () => {
        const db = fakeDb();
        const row = await writeAccessChange(db, entry);
        expect(db.calls.map((c) => c[0])).toEqual(['accessChangeLog.create', 'businessProfile.update', 'auditLog.create']);
        expect(row.action).toBe('GRANT_ADDED');
        const data = db.calls[0][1].data;
        expect(data.before).toEqual({ permissions: ['a'] });
        expect(data.after).toMatchObject({ permissions: ['a', 'b'], diff: { added: ['b'], removed: [] } });
        expect(db.calls[1][1].data).toEqual({ accessEpoch: { increment: 1 } });
        const mirror = db.calls[2][1].data;
        expect(mirror.metadata).toMatchObject({ businessProfileId: 'biz-a', accessChangeLogId: 'log-1', _bizAudit: true });
        expect(mirror.targetType).toBe('ACCESS');
    });

    test('an unknown action, an unknown actor kind or a missing business is refused before anything is written', async () => {
        for (const bad of [{ ...entry, action: 'MADE_UP' }, { ...entry, actorKind: 'ROBOT' }, { ...entry, businessProfileId: undefined }]) {
            const db = fakeDb();
            await expect(writeAccessChange(db, bad)).rejects.toThrow();
            expect(db.calls).toEqual([]);
        }
    });

    test('a failing log write is NOT swallowed', async () => {
        await expect(writeAccessChange(fakeDb({ failOn: 'accessChangeLog.create' }), entry)).rejects.toThrow('accessChangeLog.create failed');
        await expect(writeAccessChange(fakeDb({ failOn: 'auditLog.create' }), entry)).rejects.toThrow('auditLog.create failed');
    });

    test('every documented action is accepted', async () => {
        for (const action of ACCESS_ACTIONS) {
            await expect(writeAccessChange(fakeDb(), { businessProfileId: 'biz-a', action })).resolves.toBeDefined();
        }
    });
});

describe('recordAccessChange: the change and its log commit or roll back together', () => {
    // A transaction stand-in: remembers writes and discards them if the callback throws.
    function txPrisma(db) {
        const committed = [];
        return {
            committed,
            $transaction: async (fn) => {
                const staged = [];
                const tx = {
                    ...db,
                    role: { create: async (a) => { staged.push(['role', a]); return { id: 'role-1' }; } },
                };
                try {
                    const out = await fn(tx);
                    committed.push(...staged, ...db.calls);
                    return out;
                } catch (err) { throw err; }
            },
        };
    }

    test('success returns the change result with the log row written', async () => {
        const db = fakeDb();
        const prisma = txPrisma(db);
        const out = await recordAccessChange(
            prisma,
            (tx) => tx.role.create({ data: {} }),
            (role) => ({ businessProfileId: 'biz-a', action: 'ROLE_CREATED', after: ['x'], subjectEmployeeId: role.id }),
        );
        expect(out).toEqual({ id: 'role-1' });
        expect(prisma.committed.map((c) => c[0])).toEqual(expect.arrayContaining(['role', 'accessChangeLog.create']));
    });

    test('when the log cannot be written the whole change fails (nothing committed)', async () => {
        const db = fakeDb({ failOn: 'accessChangeLog.create' });
        const prisma = txPrisma(db);
        await expect(recordAccessChange(
            prisma,
            (tx) => tx.role.create({ data: {} }),
            () => ({ businessProfileId: 'biz-a', action: 'ROLE_CREATED' }),
        )).rejects.toThrow('accessChangeLog.create failed');
        expect(prisma.committed).toEqual([]);
    });
});

describe('the append-only guard', () => {
    test('the migration refuses UPDATE and DELETE on AccessChangeLog with a trigger', () => {
        const fs = require('fs');
        const path = require('path');
        const sql = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'migrations', '20261213120000_access_model_foundation', 'migration.sql'), 'utf8');
        expect(sql).toMatch(/BEFORE UPDATE OR DELETE ON "AccessChangeLog"/);
        expect(sql).toMatch(/RAISE EXCEPTION 'AccessChangeLog is append-only'/);
    });

    test('the module offers no way to update or delete a row', () => {
        const src = require('fs').readFileSync(require.resolve('../services/access/accessAuditService'), 'utf8');
        expect(src).not.toMatch(/accessChangeLog\.(update|delete|upsert|deleteMany|updateMany)/);
    });
});
