// =============================================================================
// The release signature's verification key, after its rotation on 2026-12-01.
//
// The key pinned on 2026-11-17 was generated in an agent workspace and its
// private half was left readable there. It is retired: the pinned key must be
// a different, valid Ed25519 key, and a release signed with the retired key's
// private half must be refused. The new private key was made on the operator's
// own machine and is not in this repository, CI or any workspace.
// =============================================================================

const crypto = require('crypto');
const {
    DEPLOY_AUTH,
    RETIRED_DEPLOY_AUTH_KEYS,
    computeDeployAuthorizationToken,
    deployAuthorizationVerdict,
} = require('../infra/lib/releaseTargetGuard');

const rawOf = (pem) => crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');

describe('the pinned release key', () => {
    test('is a valid Ed25519 public key', () => {
        expect(crypto.createPublicKey(DEPLOY_AUTH.publicKeyPem).asymmetricKeyType).toBe('ed25519');
    });

    test('is not a retired key', () => {
        expect(RETIRED_DEPLOY_AUTH_KEYS.length).toBeGreaterThan(0);
        expect(RETIRED_DEPLOY_AUTH_KEYS).not.toContain(rawOf(DEPLOY_AUTH.publicKeyPem));
    });

    test('is the key rotated in on 2026-12-01', () => {
        expect(rawOf(DEPLOY_AUTH.publicKeyPem)).toBe('MCowBQYDK2VwAyEAyw87FQl4ATDCMQiyuMCYQFApu45visEyrISJaFfS8Rc=');
    });

    test('a release signed with any other private key is refused, before anything else is read', () => {
        for (const stranger of [crypto.generateKeyPairSync('ed25519').privateKey]) {
            const token = computeDeployAuthorizationToken(stranger.export({ type: 'pkcs8', format: 'pem' }), {
                commit: 'a'.repeat(40),
            });
            const verdict = deployAuthorizationVerdict({ AZM_DEPLOY_AUTH_TOKEN: token, RENDER_GIT_COMMIT: 'a'.repeat(40) });
            expect(verdict.ok).toBe(false);
            expect(verdict.code).toBe('RELEASE_REFUSED_INVALID_DEPLOY_AUTHORIZATION');
            expect(verdict.detail.reason).toMatch(/pinned release key/);
        }
    });
});

describe('the release deputy key, added on 2026-12-23', () => {
    const commit = 'a'.repeat(40);
    const pinnedDeputy = DEPLOY_AUTH.deputyPublicKeyPem;
    const deputy = crypto.generateKeyPairSync('ed25519');
    const signed = (options) => computeDeployAuthorizationToken(
        deputy.privateKey.export({ type: 'pkcs8', format: 'pem' }),
        { commit, ...options },
    );
    const verdictFor = (token, env = {}) => deployAuthorizationVerdict({
        AZM_DEPLOY_AUTH_TOKEN: token, RENDER_GIT_COMMIT: commit, ...env,
    });

    beforeEach(() => { DEPLOY_AUTH.deputyPublicKeyPem = deputy.publicKey.export({ type: 'spki', format: 'pem' }); });
    afterEach(() => { DEPLOY_AUTH.deputyPublicKeyPem = pinnedDeputy; });

    test('is a valid Ed25519 key, separate from the operator key and from every retired key', () => {
        expect(crypto.createPublicKey(pinnedDeputy).asymmetricKeyType).toBe('ed25519');
        expect(rawOf(pinnedDeputy)).toBe('MCowBQYDK2VwAyEAo8GMvsGx3gDcQ+sdOniBRDw9U/usSNoD+/6J3AEJNAk=');
        expect(rawOf(pinnedDeputy)).not.toBe(rawOf(DEPLOY_AUTH.publicKeyPem));
        expect(RETIRED_DEPLOY_AUTH_KEYS).not.toContain(rawOf(pinnedDeputy));
    });

    test('authorizes a release, and the verdict says who signed', () => {
        const verdict = verdictFor(signed());
        expect(verdict.ok).toBe(true);
        expect(verdict.detail.signer).toBe('release deputy');
    });

    test('is held to the same limits as the operator key', () => {
        const ago = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();
        expect(verdictFor(signed(), { RENDER_GIT_COMMIT: 'b'.repeat(40) }).code).toBe('RELEASE_REFUSED_AUTH_COMMIT');
        expect(verdictFor(signed({ serviceId: 'srv-other' })).code).toBe('RELEASE_REFUSED_AUTH_SERVICE');
        expect(verdictFor(signed({ branch: 'other' })).code).toBe('RELEASE_REFUSED_AUTH_BRANCH');
        expect(verdictFor(signed({ database: { host: 'other', port: '5432', name: 'neondb' } })).code)
            .toBe('RELEASE_REFUSED_AUTH_DATABASE');
        expect(verdictFor(signed({ ttlSeconds: 61 * 60 })).code).toBe('RELEASE_REFUSED_AUTH_WINDOW_TOO_LONG');
        expect(verdictFor(signed({ issuedAt: ago(30), expiresAt: ago(10) })).code).toBe('RELEASE_REFUSED_AUTH_EXPIRED');
    });

    test('stops working once it is withdrawn, and the operator key does not', () => {
        const pinnedOperator = DEPLOY_AUTH.publicKeyPem;
        const operator = crypto.generateKeyPairSync('ed25519');
        DEPLOY_AUTH.publicKeyPem = operator.publicKey.export({ type: 'spki', format: 'pem' });
        delete DEPLOY_AUTH.deputyPublicKeyPem;
        try {
            expect(verdictFor(signed()).code).toBe('RELEASE_REFUSED_INVALID_DEPLOY_AUTHORIZATION');
            const own = computeDeployAuthorizationToken(operator.privateKey.export({ type: 'pkcs8', format: 'pem' }), { commit });
            expect(verdictFor(own)).toMatchObject({ ok: true, detail: { signer: 'operator' } });
        } finally {
            DEPLOY_AUTH.publicKeyPem = pinnedOperator;
        }
    });
});
