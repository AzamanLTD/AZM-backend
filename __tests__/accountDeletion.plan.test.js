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
// A column "looks like a user id" when it is an integer whose camel-case words end in Id and contain a word
// that names a person: userId, creatorId, payerId, requesterId, counterpartyId, staffUserId, requestedById,
// updatedById, actorId, adminId and the like. A model holding one is a model that can hold a person's data, so it
// needs a decision even when the schema declares no relation to User. (storyId, adId and the like do not match.)
const PERSON_WORDS = new Set([
    'user', 'customer', 'owner', 'vendor', 'creator', 'payer', 'payee', 'requester', 'counterparty', 'staff', 'sender', 'receiver',
    'actor', 'viewer', 'friend', 'reviewer', 'buyer', 'seller', 'member', 'employee', 'driver', 'guest', 'author', 'admin', 'approver',
    'resolver', 'invitee', 'inviter', 'referrer', 'assignee', 'host', 'recipient', 'initiator', 'proposer', 'voter', 'beneficiary',
    'claimant', 'rider', 'passenger', 'operator', 'manager', 'bidder', 'target', 'by', 'created', 'updated', 'confirmed', 'released',
    'requested', 'ended', 'triggered', 'approved', 'rejected', 'reviewed', 'resolved', 'paid', 'onbehalfof', 'on', 'behalf',
]);
const words = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(' ');
const looksLikeUserId = (name, field) => {
    if (field.relation || field.list || field.type !== 'Int') return false;
    const w = words(name);
    return w[w.length - 1] === 'id' && w.slice(0, -1).some((x) => PERSON_WORDS.has(x));
};
const withPlainUserColumn = Object.entries(SCHEMA)
    .filter(([n, m]) => !withUserRelation.includes(n) && Object.entries(m.fields).some(([k, f]) => looksLikeUserId(k, f)))
    .map(([n]) => n);

describe('every model that holds a person\'s data has a decision', () => {
    test('each model with a relation to User, and each with a plain user id column, is classified', () => {
        const missing = [...withUserRelation, ...withPlainUserColumn].filter((n) => !plan.CLASSIFICATION[n]);
        expect(missing).toEqual([]);
    });

    test('the column test is wide enough: it sees the shared vault, split bill and chat money models that were once missed', () => {
        for (const n of ['SharedVault', 'SharedBillPayment', 'SharedBillPayRequest', 'ConversationMoneyTicket', 'AuditLog', 'DevicePairing', 'AccessChangeLog', 'BusinessPayoutRequest']) {
            expect([...withUserRelation, ...withPlainUserColumn]).toContain(n);
        }
        expect(looksLikeUserId('storyId', { type: 'Int', relation: false })).toBe(false);
        expect(looksLikeUserId('adId', { type: 'Int', relation: false })).toBe(false);
        expect(looksLikeUserId('staffUserId', { type: 'Int', relation: false })).toBe(true);
    });

    test('no classification names a model that is not in the schema', () => {
        const stale = Object.keys(plan.CLASSIFICATION).filter((n) => !SCHEMA[n]);
        expect(stale).toEqual([]);
    });

    test('every decision carries a written reason, and only the six known actions are used', () => {
        for (const [name, c] of Object.entries(plan.CLASSIFICATION)) {
            expect(Object.values(plan.ACTION)).toContain(c.action);
            if (c.action === plan.ACTION.RETAIN_SCRUB) expect(c.columns.length).toBeGreaterThan(0);
            expect(String(c.why || '').length).toBeGreaterThan(4);
            void name;
        }
    });
});

describe('the statements', () => {
    test('a statement deletes only from an ERASE model and updates only a SCRUB or RETAIN_SCRUB model', () => {
        for (const s of plan.STATEMENTS) {
            const c = plan.CLASSIFICATION[cap(s.model)];
            expect(c).toBeDefined();
            if (s.kind === 'DELETE') expect(c.action).toBe(plan.ACTION.ERASE);
            else expect([plan.ACTION.SCRUB, plan.ACTION.RETAIN_SCRUB]).toContain(c.action);
        }
    });

    test('a retained money row is changed only in the named personal columns, none of which looks like a figure, a state or a time', () => {
        const scrubbed = new Set();
        for (const s of plan.STATEMENTS.filter((x) => plan.CLASSIFICATION[cap(x.model)].action === plan.ACTION.RETAIN_SCRUB)) {
            scrubbed.add(s.model);
            const allowed = plan.CLASSIFICATION[cap(s.model)].columns;
            const written = Object.keys(s.data(NOW, { ref: 'ER-x' }));
            expect(written.length).toBeGreaterThan(0);
            for (const col of written) {
                expect(allowed).toContain(col);
                expect(plan.FIGURE_LIKE.test(col)).toBe(false);
            }
        }
        // the model each row type is expected to cover: nothing retained with personal text is left out
        for (const m of ['trade', 'businessOrder', 'orderTracking', 'transitBooking', 'reservation', 'peerTransfer', 'auditLog']) expect(scrubbed.has(m)).toBe(true);
        // and nothing that holds a figure is ever on an allowed list
        for (const [name, c] of Object.entries(plan.CLASSIFICATION).filter(([, v]) => v.action === plan.ACTION.RETAIN_SCRUB)) {
            for (const col of c.columns) {
                expect(SCHEMA[name].fields[col]).toBeDefined();
                expect(SCHEMA[name].fields[col].type).not.toBe('Decimal');
            }
        }
    });

    test('no statement targets a money, ledger or staff table, and the protected list is exactly those', () => {
        const touched = new Set(plan.STATEMENTS.map((s) => s.model));
        for (const protectedModel of plan.PROTECTED_MODELS) expect(touched.has(protectedModel)).toBe(false);
        const expected = Object.entries(plan.CLASSIFICATION)
            .filter(([, c]) => c.action === plan.ACTION.RETAIN_FINANCIAL || c.action === plan.ACTION.RETAIN_ADMIN)
            .map(([n]) => n[0].toLowerCase() + n.slice(1)).sort();
        expect([...plan.PROTECTED_MODELS].sort()).toEqual(expected);
        for (const money of ['withdrawal', 'transactionHistory', 'smartEscrow', 'ledgerAccount', 'ledgerTransaction', 'journalEntry', 'walletAddress', 'susuContribution', 'currencyWallet', 'sharedVault', 'sharedBillPayment', 'conversationMoneyTicket', 'businessPayoutRequest']) {
            expect(plan.PROTECTED_MODELS).toContain(money);
        }
    });

    test('every statement is scoped: its where is a function of the user id and names real columns of that model', () => {
        for (const s of plan.STATEMENTS) {
            const model = SCHEMA[cap(s.model)];
            expect(model).toBeDefined();
            const where = s.where(42); // for a statement reached through another table, the filter on that table
            if (s.scope) expect(SCHEMA[cap(s.scope.model)]).toBeDefined();
            expect(Object.keys(where).length).toBeGreaterThan(0);
            // The user id must appear in the filter, so no statement can run unscoped.
            expect(Object.values(where)).toContain(42);
            const whereModel = s.scope ? SCHEMA[cap(s.scope.model)] : model;
            for (const col of Object.keys(where)) expect(whereModel.fields[col] && !whereModel.fields[col].relation).toBeTruthy();
            if (s.scope) expect(model.fields[s.scope.into] && !model.fields[s.scope.into].relation).toBeTruthy();
        }
    });

    test('every column an UPDATE writes exists, is a plain column, and is optional when the value is null', () => {
        for (const s of plan.STATEMENTS.filter((x) => x.kind === 'UPDATE')) {
            const model = SCHEMA[cap(s.model)];
            for (const [col, value] of Object.entries(s.data(NOW, { ref: 'ER-x' }))) {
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
        for (const kept of ['id', 'role', 'kycStatus', 'availableBalance', 'nativeGhsBalance', 'escrowLockedBalance', 'vendorUnallocatedBalance', 'disputeEscrowBalance']) {
            expect(Object.keys(data)).not.toContain(kept);
        }
        expect(data.username).toBe('deleted_ER-x');
        expect(data.isDeleted).toBe(true);
        // the routes money used to find the account by are closed; loyalty value is zeroed
        expect(data).toMatchObject({ moolrePaymentId: null, tatumPolygonAddress: null, azmBalance: 0, activeDiscountCredit: 0 });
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
        // a retained money row: never deleted, only its named columns, never a figure
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'DELETE', model: 'trade', where }])).toThrow(/deletes rows of a RETAIN_SCRUB model/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'UPDATE', model: 'trade', where, data: () => ({ amount: 0 }) }])).toThrow(/does not allow/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'UPDATE', model: 'trade', where, data: () => ({ status: 'CANCELLED' }) }])).toThrow(/does not allow/);
        expect(() => plan.assertPlanSafe([{ id: 'x', kind: 'UPDATE', model: 'trade', where, data: () => ({ proofUrl: null }) }])).not.toThrow();
    });
});
