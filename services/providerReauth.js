// services/providerReauth.js
// =============================================================================
// Fresh proof from Google or Apple that the person at the keyboard holds the
// sign-in linked to this account: a Firebase ID token that Firebase Admin
// verifies, for the provider id already on the account, signed in within the
// last five minutes (auth_time). It never links anything.
//
// Used where a session token alone is not enough: deleting an account
// (middleware/requireDeletionReauth.js) and setting a first password
// (controllers/setPasswordController.js).
// =============================================================================
'use strict';

const logger = require('../src/config/logger');

const FRESH_SIGN_IN_SECONDS = 5 * 60;

async function verifyProviderSignIn({ provider, idToken, user, nowSeconds }) {
    if (!['google', 'apple'].includes(provider) || typeof idToken !== 'string' || !idToken) {
        return { ok: false, status: 401, code: 'REAUTH_REQUIRED', message: 'Sign in again with Google or Apple to confirm.' };
    }
    const linked = provider === 'google' ? user.googleId : user.appleId;
    if (!linked) return { ok: false, status: 401, code: 'REAUTH_FAILED', message: 'That sign-in is not linked to this account.' };

    let decoded;
    try {
        const { initializeFirebase } = require('../utils/firebaseApp');
        const { getAuth } = require('firebase-admin/auth');
        // Firebase Admin is the only authority for a provider sign-in. If it is
        // not running, the answer is "cannot confirm", never "confirmed".
        if (!initializeFirebase()) return { ok: false, status: 503, code: 'REAUTH_UNAVAILABLE', message: 'Sign-in confirmation is unavailable. Nothing was changed.' };
        decoded = await getAuth().verifyIdToken(idToken, true);
    } catch (err) {
        logger.warn({ err: err && err.code }, '[provider-reauth] provider token refused');
        return { ok: false, status: 401, code: 'REAUTH_FAILED', message: 'That sign-in could not be confirmed.' };
    }
    const uid = decoded.uid || decoded.sub;
    const authTime = Number(decoded.auth_time);
    if (uid !== linked || decoded.firebase?.sign_in_provider !== provider + '.com') return { ok: false, status: 401, code: 'REAUTH_FAILED', message: 'That sign-in is not linked to this account.' };
    if (!Number.isFinite(authTime) || authTime > nowSeconds + 60 || nowSeconds - authTime > FRESH_SIGN_IN_SECONDS) {
        return { ok: false, status: 401, code: 'REAUTH_STALE', message: 'Sign in again to confirm; this sign-in is too old.' };
    }
    return { ok: true, claims: decoded };
}

module.exports = { verifyProviderSignIn, FRESH_SIGN_IN_SECONDS };
