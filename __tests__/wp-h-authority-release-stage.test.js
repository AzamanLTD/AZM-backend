// §WP-H C10/I.7 — a release must never provision a security boundary, and an
// absent boundary must not fail a deploy that cannot be enforced yet.
'use strict';

const path = require('path');
const fs = require('fs');

jest.mock('../src/services/authorityActivationEnforcement', () => {
    const actual = jest.requireActual('../src/services/authorityActivationEnforcement');
    return {
        ...actual,
        inspectEnforcement: jest.fn(),
    };
});

const enforcement = require('../src/services/authorityActivationEnforcement');
const { verifyAuthorityBoundary } = require('../infra/verify-authority-boundary');

const ROOT = path.join(__dirname, '..');

const inspectAs = (problems) => enforcement.inspectEnforcement.mockResolvedValue({
    established: problems.length === 0, problems, diagnostics: {}, row: null,
});

describe('WP-H release-chain authority verification', () => {
    beforeEach(() => jest.clearAllMocks());

    test('the stage is wired last in the release chain and present in CI', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
        const chain = pkg.scripts.release.split(' && ').map((s) => s.trim());
        expect(chain[chain.length - 1]).toBe('node infra/verify-authority-boundary.js');

        // Presence in the file is NOT enough: a line appended inside another
        // step's `run:` scalar still "contains" the string while making the whole
        // workflow unparseable, which is exactly how this broke CI once. Parse the
        // file and require the stage to be a real step of its own.
        const yaml = require('js-yaml');
        const wfText = fs.readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8');
        const wf = yaml.load(wfText);
        const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []);
        const matches = steps.filter((s) => String(s.run || '').includes('node infra/verify-authority-boundary.js'));
        expect(matches).toHaveLength(1);
        expect(matches[0].name).toBeTruthy();
        // and it must not be swallowed into a multi-line run block
        expect(matches[0].run.trim()).toBe('node infra/verify-authority-boundary.js');
    });

    test('the stage provisions nothing: it never issues DDL or grants', () => {
        const src = fs.readFileSync(path.join(ROOT, 'infra/verify-authority-boundary.js'), 'utf8');
        for (const forbidden of ['CREATE ', 'ALTER ', 'GRANT ', 'DROP ', 'INSERT INTO', 'REVOKE ']) {
            expect(src).not.toContain(forbidden);
        }
    });

    test('an absent boundary passes and says provisioning is a DBA action', async () => {
        inspectAs([enforcement.PROBLEM.TABLE_MISSING]);
        const log = jest.fn();
        const r = await verifyAuthorityBoundary({}, { log });
        expect(r.verdict).toBe('ABSENT');
        expect(r.ok).toBe(true);
        expect(log.mock.calls.flat().join(' ')).toMatch(/Provisioning is a DBA action/);
    });

    test('the production shape: no table and an unsplit connection -> ABSENT and passes', async () => {
        // Production gets tables from installers only (never `db push`), so it
        // has no activation table, and it connects as the database owner. Seen
        // in a release rehearsal from the live schema: this was DRIFT and failed
        // the release's last step.
        for (const unsplit of [
            [enforcement.PROBLEM.SESSION_IDENTITY_PRIVILEGED],
            [enforcement.PROBLEM.RUNTIME_IS_SUPERUSER, enforcement.PROBLEM.SESSION_IDENTITY_PRIVILEGED],
        ]) {
            inspectAs([...unsplit, enforcement.PROBLEM.TABLE_MISSING]);
            const r = await verifyAuthorityBoundary({}, {});
            expect(r.verdict).toBe('ABSENT');
            expect(r.ok).toBe(true);
        }
        inspectAs([enforcement.PROBLEM.SESSION_IDENTITY_PRIVILEGED, enforcement.PROBLEM.TABLE_MISSING]);
        const strict = await verifyAuthorityBoundary({}, { strict: true });
        expect(strict.verdict).toBe('ABSENT_STRICT');
        expect(strict.ok).toBe(false);
    });

    test('no table plus anything outside the split family is still DRIFT', async () => {
        // With the table missing the inspector returns early; the one other
        // problem it can then report outside the split family is a session it
        // cannot prove. That must still stop the release.
        inspectAs([enforcement.PROBLEM.TABLE_MISSING, enforcement.PROBLEM.SESSION_IDENTITY_UNPROVABLE]);
        const r = await verifyAuthorityBoundary({}, {});
        expect(r.verdict).toBe('DRIFT');
        expect(r.ok).toBe(false);
    });

    test('an absent boundary FAILS under --strict (use once the split is done)', async () => {
        inspectAs([enforcement.PROBLEM.TABLE_MISSING]);
        const r = await verifyAuthorityBoundary({}, { strict: true });
        expect(r.verdict).toBe('ABSENT_STRICT');
        expect(r.ok).toBe(false);
    });

    test('the CI shape: table present, nothing installed, runtime unsplit -> NOT_PROVISIONED and passes', async () => {
        // Exactly what a schema-pushed database looks like: the table exists because
        // the schema creates it, but no guard triggers, no activation function, and
        // the runtime still owns it. This must NOT block a release.
        inspectAs([
            enforcement.PROBLEM.RUNTIME_IS_SUPERUSER,
            enforcement.PROBLEM.RUNTIME_OWNS_TABLE,
            enforcement.PROBLEM.RUNTIME_CAN_SET_ROLE_TO_OWNER,
            enforcement.PROBLEM.RUNTIME_CAN_INSERT,
            enforcement.PROBLEM.RUNTIME_CAN_UPDATE,
            enforcement.PROBLEM.RUNTIME_CAN_DELETE,
            enforcement.PROBLEM.RUNTIME_CAN_TRUNCATE,
            enforcement.PROBLEM.RUNTIME_CAN_CREATE_TRIGGER,
            enforcement.PROBLEM.TRIGGER_FUNCTION_MISSING,
            enforcement.PROBLEM.ACTIVATION_FUNCTION_MISSING,
        ]);
        const log = jest.fn();
        const r = await verifyAuthorityBoundary({}, { log });
        expect(r.verdict).toBe('NOT_PROVISIONED');
        expect(r.ok).toBe(true);
        expect(log.mock.calls.flat().join(' ')).toMatch(/UNENFORCED/);
    });

    test('once the split is done, the SAME missing objects are DRIFT, not "not provisioned"', async () => {
        // runtime is a dedicated non-owner role, so the boundary SHOULD be installed;
        // a missing guard trigger is now real drift and must stop the release.
        inspectAs([
            enforcement.PROBLEM.TRIGGER_FUNCTION_MISSING,
            enforcement.PROBLEM.ACTIVATION_FUNCTION_MISSING,
        ]);
        const r = await verifyAuthorityBoundary({}, {});
        expect(r.verdict).toBe('DRIFT');
        expect(r.ok).toBe(false);
    });

    test('never-provisioned fails under --strict', async () => {
        inspectAs([
            enforcement.PROBLEM.RUNTIME_IS_SUPERUSER,
            enforcement.PROBLEM.TRIGGER_FUNCTION_MISSING,
            enforcement.PROBLEM.ACTIVATION_FUNCTION_MISSING,
        ]);
        const r = await verifyAuthorityBoundary({}, { strict: true });
        expect(r.verdict).toBe('NOT_PROVISIONED_STRICT');
        expect(r.ok).toBe(false);
    });

    test('a sound boundary passes', async () => {
        inspectAs([]);
        const r = await verifyAuthorityBoundary({}, {});
        expect(r.verdict).toBe('SOUND');
        expect(r.ok).toBe(true);
    });

    test('drift fails the release', async () => {
        inspectAs([enforcement.PROBLEM.RUNTIME_IS_SUPERUSER]);
        const r = await verifyAuthorityBoundary({}, {});
        expect(r.verdict).toBe('DRIFT');
        expect(r.ok).toBe(false);
    });

    test('a probe failure is UNVERIFIABLE, never treated as absent', async () => {
        inspectAs([enforcement.PROBLEM.ENFORCEMENT_PROBE_FAILED]);
        const r = await verifyAuthorityBoundary({}, {});
        expect(r.verdict).toBe('UNVERIFIABLE');
        expect(r.ok).toBe(false);
    });
});
