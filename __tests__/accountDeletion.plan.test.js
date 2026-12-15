/**
 * The erasure plan against the real schema file: every table that holds a
 * person's data has a decision, no statement can reach a money table, and every
 * column a statement writes exists and can hold what is written. A new model
 * with a relation to User fails here until someone decides what deletion does to it.
 */
const { SCHEMA } = require('../test-support/storeRewardsPrismaStub');
const plan = require('../services/accountDeletion/erasurePlan');

const cap = (s) => s[0].toUpperCase() + s.slice(1);
const NOW = new Date('2026-12-20T10:00:00Z');

const withUserRelation = Object.entries(SCHEMA).filter(([, m]) => Object.values(m.fields).some((f) => f.type === 'User')).map(([n]) => n);
const withPlainUserColumn = Object.entries(SCHEMA)
    .filter(([n, m]) => !withUserRelation.includes(n) && Object.keys(m.fields).some((k) => /^(userId|customerId|ownerId|vendorId)$/.test(k)))
    .map(([n]) => n);

describe('every model that holds a person\'s data has a decision', () => {
    test('each model with a relation to User, and each with a plain user id column, is classified', () => {
        const missing = [...withUserRelation, ...withPlainUserColumn].filter((n) => !plan.CLASSIFICATION[n]);
        expect(missing).toEqual([]);
    });

    test('no classification names a model that is not in the schema', () => {
        const stale = Object.keys(plan.CLASSIFICATION).filter((n) => !SCHEMA[n]);
        expect(stale).toEqual([]);
    });

    test('every decision carries a written reason, and only the five known actions are used', () => {
        for (const [name, c] of Object.entries(plan.CLASSIFICATION)) {
            expect(Object.values(plan.ACTION)).toContain(c.action);
            expect(String(c.why || '').length).toBeGreaterThan(4);
            void name;
        }
    });
});

describe('the statements', () => {
    test('a statement deletes only from an ERASE model and updates only a SCRUB model', () => {
        for (const s of plan.STATEMENTS) {
            const c = plan.CLASSIFICATION[cap(s.model)];
            expect(c).toBeDefined();
            expect(c.action).toBe(s.kind === 'DELETE' ? plan.ACTION.ERASE : plan.ACTION.SCRUB);
        }
    });

    test('no statement targets a money, ledger or staff table, and the protected list is exactly those', () => {
        const touched = new Set(plan.STATEMENTS.map((s) => s.model));
        for (const protectedModel of plan.PROTECTED_MODELS) expect(touched.has(protectedModel)).toBe(false);
        const expected = Object.entries(plan.CLASSIFICATION)
            .filter(([, c]) => c.action === plan.ACTION.RETAIN_FINANCIAL || c.action === plan.ACTION.RETAIN_ADMIN)
            .map(([n]) => n[0].toLowerCase() + n.slice(1)).sort();
        expect([...plan.PROTECTED_MODELS].sort()).toEqual(expected);
        for (const money of ['trade', 'withdrawal', 'transactionHistory', 'smartEscrow', 'businessOrder', 'ledgerAccount', 'ledgerTransaction', 'journalEntry', 'walletAddress', 'susuContribution', 'peerTransfer', 'currencyWallet']) {
            expect(plan.PROTECTED_MODELS).toContain(money);
        }
    });

    test('every statement is scoped: its where is a function of the user id and names real columns of that model', () => {
        for (const s of plan.STATEMENTS) {
            const model = SCHEMA[cap(s.model)];
            expect(model).toBeDefined();
            const where = s.where(42);
            expect(Object.keys(where).length).toBeGreaterThan(0);
            // The user id must appear in the filter, so no statement can run unscoped.
            expect(Object.values(where)).toContain(42);
            for (const col of Object.keys(where)) expect(model.fields[col] && !model.fields[col].relation).toBeTruthy();
        }
    });

    test('every column an UPDATE writes exists, is a plain column, and is optional when the value is null', () => {
        for (const s of plan.STATEMENTS.filter((x) => x.kind === 'UPDATE')) {
            const model = SCHEMA[cap(s.model)];
            for (const [col, value] of Object.entries(s.data(NOW))) {
                const field = model.fields[col];
                expect(field).toBeDefined();
                expect(field.relation).toBe(false);
                if (value === null) expect(`${s.id}.${col} optional=${field.optional}`).toBe(`${s.id}.${col} optional=true`);
            }
        }
    });

    test('the user rewrite writes only real optional-or-defaulted columns, and nulls only optional ones', () => {
        const data = plan.userStatement('ER-x', NOW);
        const model = SCHEMA.User;
        for (const [col, value] of Object.entries(data)) {
            const field = model.fields[col];
            expect(`${col}:${!!field}`).toBe(`${col}:true`);
            expect(field.relation).toBe(false);
            if (value === null || value === plan.JSON_NULL) expect(`${col} optional=${field.optional}`).toBe(`${col} optional=true`);
        }
        // identity and money are not in it
        for (const kept of ['id', 'role', 'kycStatus', 'availableBalance', 'nativeGhsBalance', 'escrowLockedBalance', 'moolrePaymentId', 'tatumPolygonAddress']) {
            expect(Object.keys(data)).not.toContain(kept);
        }
        expect(data.username).toBe('deleted_ER-x');
        expect(data.isDeleted).toBe(true);
    });

    test('the erased password cannot be matched by bcrypt', () => {
        const bcrypt = require('bcryptjs');
        const { password } = plan.userStatement('ER-x', NOW);
        expect(bcrypt.compareSync('', password)).toBe(false);
        expect(bcrypt.compareSync(password, password)).toBe(false);
        expect(plan.userStatement('ER-x', NOW).password).not.toBe(password); // random each time
    });

    test('assertPlanSafe refuses a statement that targets a protected model, an unclassified one, or the wrong kind', () => {
        const where = (u) => ({ userId: u });
        expect(() => plan.assertPlanSafe(plan.STATEMENTS)).not.toThrow();
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'DELETE', model: 'withdrawal', where }])).toThrow(/protected model/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'UPDATE', model: 'transactionHistory', where, data: () => ({}) }])).toThrow(/protected model/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'DELETE', model: 'madeUpTable', where }])).toThrow(/unclassified/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'DELETE', model: 'ad', where }])).toThrow(/deletes rows of a SCRUB model/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'UPDATE', model: 'notification', where, data: () => ({}) }])).toThrow(/updates rows of a ERASE model/);
    });
});
