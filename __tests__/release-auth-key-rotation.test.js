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
